import { CHAINS, validateRpcUrl } from '@ghostpay/chain-adapters';
import { isValidV3OnionHost, validateOnionUrl } from '@ghostpay/net-transport/browser';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TESTNET_CHAIN_IDS } from '@ghostpay/scan-source';
import { MARKER, MUTATIONS, Tally, check, expectDetected, joinUrl, leaks, mutate, onionHostFor, pubkeyArb, recordExtra, type Mutation, type UrlParts } from '../test/torqaKit';
import { UserFacingError } from './errors';
import {
  DEFAULT_SCAN_PRIVACY,
  SCAN_PRIVACY_KEY,
  checkIndexerUrl,
  checkScanEndpoint,
  loadScanPrivacy,
  planScan,
  privatePathForbidsDirect,
  saveScanPrivacy,
  sanitizeScanPrivacy,
  type ScanPlan,
  type ScanPrivacySettings,
  type ScanTransportKind,
} from './scanPrivacy';

// Milestone G (fuzz): configuration/input cases for the scan privacy settings reader, URL validators and planner.
const AREA = 'scanPrivacy';
const TRANSPORTS: readonly ScanTransportKind[] = ['direct', 'tor-browser', 'local-proxy'];
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const chainArb = fc.constantFrom(...CHAINS);

// ---------------------------------------------------------------------------------------------- generators
const hostArb = fc.oneof(
  fc.constantFrom('localhost', '127.0.0.1', '[::1]', 'example.org', 'rpc.example.org', '127.0.0.1.evil.example', 'evil.localhost', '0x7f.1', '2130706433', '[::ffff:127.0.0.1]', 'xn--e1afmkfd.example', '', 'a'.repeat(300) + '.example', 'LOCALHOST', 'localhost.', `${MARKER}.example`),
  fc.domain(),
);
const urlArb: fc.Arbitrary<string> = fc.oneof(
  { weight: 8, arbitrary: fc.record({
    scheme: fc.constantFrom('https', 'http', 'wss', 'ws', 'ftp', 'file', 'javascript', 'data', 'HTTPS', 'https ', ''),
    sep: fc.constantFrom('://', ':/', ':', '//'),
    userinfo: fc.constantFrom('', '', '', `user:${MARKER}@`, `${MARKER}@`, ':@', `${MARKER}:@`, '%40@'),
    host: hostArb,
    port: fc.constantFrom('', '', ':443', ':8545', ':0', ':65536', ':99999', ':x'),
    path: fc.constantFrom('', '/', '//', '/rpc', '/rpc/', `/${MARKER}/key`, '/a/../b', '/%2e%2e/'),
    query: fc.constantFrom('', '', `?apikey=${MARKER}`, '?'),
    hash: fc.constantFrom('', '', `#${MARKER}`, '#'),
    pad: fc.constantFrom('', ' ', '\t\n', ' '),
  }).map((p) => `${p.pad}${p.scheme}${p.sep}${p.userinfo}${p.host}${p.port}${p.path}${p.query}${p.hash}${p.pad}`) },
  { weight: 2, arbitrary: fc.string({ unit: 'binary', maxLength: 120 }).map((s) => s + MARKER) },
  { weight: 1, arbitrary: fc.webUrl({ withFragments: true, withQueryParameters: true }) },
);

const settingsKeys = ['transport', 'endpoints', 'requireProxy', 'windowBlocks', 'jitterMinMs', 'jitterMaxMs', 'source', 'indexerUrls', 'openLaneBudget', 'unreadable', 'unknown'] as const;
const chainKey = fc.oneof(fc.constantFrom(...CHAINS.map((c) => String(c.chainId))), fc.constantFrom('0', '01', '-1', '1e3', '__proto__', 'constructor', ''), fc.nat().map(String));
const urlMap = fc.oneof(fc.dictionary(chainKey, urlArb, { maxKeys: 4 }), fc.constantFrom<unknown>(null, [], 'x', 7, { 84532: 5 }));
const rawFieldValue: Record<(typeof settingsKeys)[number], fc.Arbitrary<unknown>> = {
  transport: fc.oneof(fc.constantFrom<unknown>(...TRANSPORTS, 'TOR', 'local_proxy', '', null, 3, ['direct'])),
  endpoints: urlMap,
  requireProxy: fc.constantFrom<unknown>(true, false, 'true', 1, 0, null),
  windowBlocks: fc.oneof(fc.integer({ min: -5, max: 200_000 }), fc.constantFrom<unknown>(1.5, NaN, Infinity, '10', null)),
  jitterMinMs: fc.oneof(fc.integer({ min: -5, max: 20_000 }), fc.constantFrom<unknown>(0.5, NaN, null)),
  jitterMaxMs: fc.oneof(fc.integer({ min: -5, max: 20_000 }), fc.constantFrom<unknown>(0.5, NaN, null)),
  source: fc.constantFrom<unknown>('rpc', 'indexer', 'RPC', '', null, 1),
  indexerUrls: urlMap,
  openLaneBudget: fc.oneof(fc.integer({ min: -5, max: 200_000 }), fc.constantFrom<unknown>(0, NaN, '5', null)),
  unreadable: fc.constantFrom<unknown>(true, false, 'true', null),
  unknown: fc.jsonValue({ maxDepth: 2 }),
};
const rawSettingsArb: fc.Arbitrary<Record<string, unknown>> = fc.record(
  Object.fromEntries(settingsKeys.map((k) => [k, rawFieldValue[k]])),
  { requiredKeys: [] },
);
const rawAnyArb: fc.Arbitrary<unknown> = fc.oneof({ weight: 8, arbitrary: rawSettingsArb }, { weight: 1, arbitrary: fc.anything() }, { weight: 1, arbitrary: fc.constantFrom<unknown>(null, undefined, [], 'x', 0, true) });

// -------------------------------------------------------------------------------------------------- oracles
function endpointViolations(out: string, transport: ScanTransportKind): string[] {
  const v: string[] = [];
  let u: URL;
  try { u = new URL(out); } catch { return ['accepted output is not a URL']; }
  if (u.username !== '' || u.password !== '') v.push('userinfo');
  if (u.hash !== '') v.push('fragment');
  if (u.hostname === '') v.push('empty host');
  const loop = LOOPBACK.has(u.hostname);
  const secure = u.protocol === 'https:' || u.protocol === 'wss:';
  if (!secure && !(u.protocol === 'http:' && loop && transport === 'local-proxy')) v.push(`scheme ${u.protocol}`);
  if (transport === 'local-proxy' && !loop) v.push('non-loopback local proxy');
  return v;
}
function indexerViolations(out: string, transport: ScanTransportKind): string[] {
  const v: string[] = [];
  let u: URL;
  try { u = new URL(out); } catch { return ['accepted output is not a URL']; }
  const loop = LOOPBACK.has(u.hostname);
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') v.push('userinfo/query/fragment');
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && loop))) v.push(`scheme ${u.protocol}`);
  if (transport === 'local-proxy' && !loop) v.push('non-loopback indexer behind local proxy');
  if (out.endsWith('/') && new URL(out).pathname !== '/') v.push('trailing slash kept');
  return v;
}
function planViolations(s: ScanPrivacySettings, plan: ScanPlan): string[] {
  const v: string[] = [];
  if (s.unreadable === true && plan.kind !== 'blocked') v.push('unreadable settings planned a scan');
  if (s.requireProxy && s.transport === 'direct' && plan.kind !== 'blocked') v.push('required private path planned Direct');
  if (plan.kind === 'blocked') return String(plan.reasonMessage.key).length === 0 ? ['blocked without reason'] : v;
  if (privatePathForbidsDirect(s) && plan.useSecondary) v.push('direct second RPC under required proxy');
  if (s.transport === 'local-proxy') {
    if (plan.endpoint === undefined) v.push('local proxy without endpoint (would use Settings RPC directly)');
    else v.push(...endpointViolations(plan.endpoint, 'local-proxy'));
    if (!plan.allowLoopbackHttp) v.push('loopback flag lost');
  } else {
    if (plan.allowLoopbackHttp) v.push('loopback http allowed without local proxy');
    if (plan.endpoint !== undefined) v.push(...endpointViolations(plan.endpoint, s.transport));
  }
  if (plan.indexerUrl !== undefined) v.push(...indexerViolations(plan.indexerUrl, s.transport));
  if ((plan.indexerUrl !== undefined) !== (s.source === 'indexer')) v.push('indexer plan does not follow source');
  return v;
}
type LoadVerdict = { readonly text: string | null; readonly result: ScanPrivacySettings };
function loadViolations({ text, result }: LoadVerdict): string[] {
  const v: string[] = [];
  const unreadable = result.unreadable === true;
  if (unreadable) {
    if (planScan(result, CHAINS[0]!).kind !== 'blocked') v.push('unreadable but not blocked');
    if (!privatePathForbidsDirect(result)) v.push('unreadable does not forbid direct');
    if (!result.requireProxy) v.push('unreadable without requireProxy');
    return v;
  }
  if (text === 'THROW') return ['storage read failed but result is readable'];
  if (text === null) return result.transport === 'direct' && !result.requireProxy ? [] : ['nothing saved but not defaults'];
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return ['unparseable saved text did not fail closed']; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return ['non-object saved text did not fail closed'];
  const o = parsed as Record<string, unknown>;
  if (o['requireProxy'] === true && !result.requireProxy) v.push('saved requireProxy dropped');
  if (result.transport === 'direct' && !result.requireProxy) {
    if (!(o['transport'] === undefined || o['transport'] === 'direct') || !(o['requireProxy'] === undefined || o['requireProxy'] === false)) v.push('weakened to unrequired Direct');
  }
  for (const k of ['transport', 'requireProxy', 'source', 'windowBlocks', 'openLaneBudget', 'jitterMinMs', 'jitterMaxMs'] as const) {
    if (Object.prototype.hasOwnProperty.call(o, k) && o[k] !== result[k]) v.push(`field ${k} silently replaced`);
  }
  return v;
}

const typed = (e: unknown): boolean => e instanceof UserFacingError && e.translation !== undefined;
const timed = <T>(fn: () => T): { out: T; ms: number } => { const t = performance.now(); const out = fn(); return { out, ms: performance.now() - t }; };

describe('scan endpoint and indexer URL validation under generated input', () => {
  it('accepted URLs satisfy the documented scheme/host/credential rules, rejections are typed and never echo input', () => {
    check({ area: AREA, property: 'url-validators', campaign: 'config', baseRuns: 200, seedOffset: 1 }, fc.tuple(urlArb, fc.constantFrom(...TRANSPORTS)), ([raw, transport]) => {
      for (const [fn, oracle] of [[checkScanEndpoint, endpointViolations], [checkIndexerUrl, indexerViolations]] as const) {
        let out: string | undefined;
        try { out = fn(raw, transport); } catch (e) {
          expect(typed(e), `untyped error ${String(e)}`).toBe(true);
          expect(leaks(e)).toBe(false);
          continue;
        }
        expect(oracle(out, transport)).toEqual([]);
        // Normalization is stable: validating the accepted output again changes nothing.
        expect(fn(out, transport)).toBe(out);
      }
    });
  });

  it('control: the oracles flag known-bad accepted URLs', () => {
    expect(endpointViolations('http://rpc.example.org/', 'direct')).not.toEqual([]);
    expect(endpointViolations('https://u:p@rpc.example.org/', 'direct')).not.toEqual([]);
    expect(endpointViolations('https://rpc.example.org/#x', 'tor-browser')).not.toEqual([]);
    expect(endpointViolations('https://rpc.example.org/', 'local-proxy')).not.toEqual([]);
    expect(endpointViolations('http://127.0.0.1:8545/', 'direct')).not.toEqual([]);
    expect(indexerViolations('http://idx.example.org', 'direct')).not.toEqual([]);
    expect(indexerViolations('https://idx.example.org/?k=1', 'direct')).not.toEqual([]);
    expect(indexerViolations('https://idx.example.org', 'local-proxy')).not.toEqual([]);
    expect(endpointViolations('https://rpc.example.org/', 'direct')).toEqual([]);
    expect(endpointViolations('http://127.0.0.1:8545/', 'local-proxy')).toEqual([]);
    expect(leaks(new Error(`bad ${MARKER}`))).toBe(true);
  });

  it('validateRpcUrl (chain-adapters) and validateOnionUrl (net-transport) accept only documented URLs', () => {
    const goodOnion = 'https://' + 'a'.repeat(56) + '.onion/';
    check({ area: AREA, property: 'validateRpcUrl+onion', campaign: 'config', baseRuns: 100, seedOffset: 2 }, fc.tuple(urlArb, fc.boolean()), ([raw, allowLocal]) => {
      try {
        const out = validateRpcUrl(raw, { allowInsecureLocalhost: allowLocal });
        const u = new URL(out);
        expect(u.username + u.password + u.hash).toBe('');
        expect(u.hostname).not.toBe('');
        expect(['https:', 'wss:', ...(allowLocal ? ['http:', 'ws:'] : [])]).toContain(u.protocol);
        if (u.protocol === 'http:' || u.protocol === 'ws:') expect(LOOPBACK.has(u.hostname)).toBe(true);
      } catch (e) {
        expect(e instanceof Error, 'typed Error').toBe(true);
        expect((e as Error).name).toBe('ChainAdapterError');
        expect(leaks(e)).toBe(false);
      }
      for (const allowHttp of [false, true]) {
        try {
          const out = validateOnionUrl(raw, { allowHttp });
          const u = new URL(out);
          expect(isValidV3OnionHost(u.hostname)).toBe(true);
          expect(u.username + u.password + u.hash).toBe('');
          if (!allowHttp) expect(u.protocol).toBe('https:');
        } catch (e) {
          expect((e as Error).name).toBe('NetTransportError');
          expect(leaks(e)).toBe(false);
        }
      }
      expect(() => validateOnionUrl(goodOnion)).toThrow(); // 'a'*56 has no valid checksum: v3 check is not just a shape check
    });
  });
});

// ------------------------------------------------------------------------------ near-valid URL generators (items 2, 3)
/** A valid https RPC-style URL, or (local-proxy) a loopback http(s) URL. One optional single mutation follows. */
const baseParts = (loopback: boolean): fc.Arbitrary<UrlParts> => fc.record({
  scheme: loopback ? fc.constantFrom('http', 'http', 'https') : fc.constant('https'),
  host: loopback ? fc.constantFrom('127.0.0.1', 'localhost', '[::1]') : fc.oneof(fc.constantFrom('rpc.example.org', 'scan.example.org', 'idx.example.org'), fc.domain()),
  port: fc.constantFrom('', '', ':443', ':8545', ':9000'),
  path: fc.constantFrom('', '/', '/rpc', '/v1/abc', '/idx/', '/a/b/'),
  query: fc.constant(''), fragment: fc.constant(''), userinfo: fc.constant(''), pad: fc.constant(''),
});
// Mutations that every validator must refuse appear ten times in the pool so the accepted share lands in the 20-60% target;
// benign ones (IDN, trailing dot, upper-case scheme, ...) stay in because accepting-and-normalizing them is also under test.
const MUTATION_POOL: readonly Mutation[] = [...MUTATIONS, ...Array<Mutation>(4).fill('query'), ...(['userinfo', 'fragment', 'bad-port', 'scheme', 'empty-host'] as const).flatMap((m) => Array<Mutation>(9).fill(m))];
interface NearValid { readonly parts: UrlParts; readonly mutation: Mutation | undefined; readonly raw: string }
const nearValid = (loopback: boolean): fc.Arbitrary<NearValid> => fc.tuple(baseParts(loopback), fc.oneof({ weight: 2, arbitrary: fc.constant(undefined) }, { weight: 8, arbitrary: fc.constantFrom<Mutation | undefined>(...MUTATION_POOL) }), fc.nat(1000)).map(([base, m, pick]) => {
  const parts = m === undefined ? base : mutate(base, m, pick);
  return { parts, mutation: m, raw: joinUrl(parts) };
});

describe('near-valid URLs: both acceptance and rejection are exercised', () => {
  it('checkScanEndpoint / checkIndexerUrl / validateRpcUrl accept 20-60% of single-mutation inputs, every accepted output satisfies the rules', () => {
    const tally = new Tally();
    const accepted = new Map<string, Set<string>>();
    for (const [i, transport] of TRANSPORTS.entries()) {
      check({ area: AREA, property: `url-near-valid/${transport}`, campaign: 'config', baseRuns: 300, seedOffset: 30 + i }, nearValid(transport === 'local-proxy'), ({ raw, mutation }) => {
        for (const [name, fn, oracle] of [['checkScanEndpoint', checkScanEndpoint, endpointViolations], ['checkIndexerUrl', checkIndexerUrl, indexerViolations]] as const) {
          let out: string | undefined;
          try { out = fn(raw, transport); } catch (e) {
            expect(typed(e), `untyped error ${String(e)}`).toBe(true);
            expect(leaks(e)).toBe(false);
            tally.add(`${name}/${transport}`, false);
            // Completeness: an unmutated valid URL must not be refused.
            expect(mutation, `valid URL refused: ${raw}`).not.toBeUndefined();
            continue;
          }
          tally.add(`${name}/${transport}`, true);
          const set = accepted.get(`${name}/${transport}`) ?? new Set<string>(); set.add(mutation ?? 'none'); accepted.set(`${name}/${transport}`, set);
          expect(oracle(out, transport)).toEqual([]);
          expect(fn(out, transport)).toBe(out);
          // The normalized output drops query/fragment/credentials, so also judge the INPUT: refusing them is the rule, not cleaning them.
          const input = new URL(raw.trim());
          expect(input.username + input.password + input.hash, `${name} accepted credentials/fragment: ${raw}`).toBe('');
          if (name === 'checkIndexerUrl') expect(input.search, `${name} accepted a query: ${raw}`).toBe('');
        }
        // validateRpcUrl is the shared validator behind the endpoint check; strict and local-allowed variants.
        for (const allowLocal of [false, true]) {
          const name = `validateRpcUrl/${allowLocal ? 'allowLocal' : 'strict'}/${transport}`;
          try {
            const out = validateRpcUrl(raw, { allowInsecureLocalhost: allowLocal });
            tally.add(name, true);
            const u = new URL(out);
            expect(u.username + u.password + u.hash).toBe('');
            expect(u.hostname).not.toBe('');
            if (u.protocol === 'http:' || u.protocol === 'ws:') { expect(allowLocal).toBe(true); expect(LOOPBACK.has(u.hostname)).toBe(true); }
            else expect(['https:', 'wss:']).toContain(u.protocol);
          } catch (e) {
            tally.add(name, false);
            expect((e as Error).name).toBe('ChainAdapterError');
            expect(leaks(e)).toBe(false);
          }
        }
      });
    }
    const ratios = tally.flush('scanPrivacy/url-near-valid');
    recordExtra('urlNearValidAcceptedMutations', Object.fromEntries([...accepted].map(([k, v]) => [k, [...v].sort()])));
    for (const [name, r] of Object.entries(ratios)) {
      // validateRpcUrl strict on a loopback-http base legitimately refuses most inputs; the 20-60% target applies to the transport-aware validators.
      if (name.startsWith('validateRpcUrl/strict/local-proxy')) { expect(r.accepted, name).toBeGreaterThan(0); expect(r.total - r.accepted, name).toBeGreaterThan(0); continue; }
      expect(r.ratio, `${name} acceptance ${r.accepted}/${r.total}`).toBeGreaterThanOrEqual(0.2);
      expect(r.ratio, `${name} acceptance ${r.accepted}/${r.total}`).toBeLessThanOrEqual(0.6);
    }
    // Every transport-aware validator saw both outcomes and at least one mutation kind in each (checked via ratios above).
    for (const t of TRANSPORTS) expect(accepted.get(`checkScanEndpoint/${t}`)?.size ?? 0).toBeGreaterThan(1);
  });

  it('control: oracles flag a validator that accepts userinfo, fragments or non-loopback proxies', () => {
    expect(endpointViolations('https://user:pw@rpc.example.org/', 'direct')).not.toEqual([]);
    expect(endpointViolations('https://rpc.example.org/#f', 'direct')).not.toEqual([]);
    expect(indexerViolations('https://idx.example.org/?apikey=k', 'direct')).not.toEqual([]);
    expect(indexerViolations('https://idx.example.org/', 'local-proxy')).not.toEqual([]);
  });
});

const ONION_MUTATIONS = ['userinfo', 'fragment', 'upper-host', 'upper-scheme', 'bad-checksum', 'bad-version', 'short', 'v2', 'subdomain', 'trailing-dot', 'percent', 'leading-space', 'ftp', 'bad-port', 'good-port', 'query', 'path'] as const;
type OnionMutation = (typeof ONION_MUTATIONS)[number];
describe('validateOnionUrl on valid v3 onion hosts and their single mutations', () => {
  it('accepts every well-formed v3 URL (>= 25% of inputs), refuses each documented violation, accepted output obeys the module rules', () => {
    const tally = new Tally();
    const kinds = new Map<string, number>();
    const arb = fc.record({
      key: pubkeyArb, scheme: fc.constantFrom('https', 'https', 'http'), allowHttp: fc.boolean(),
      port: fc.constantFrom('', '', ':443', ':80', ':8080'), path: fc.constantFrom('', '/', '/rpc', '/a/b?x=1'),
      mutation: fc.constantFrom<OnionMutation | undefined>(...Array<undefined>(8).fill(undefined), ...ONION_MUTATIONS), pick: fc.nat(100),
    });
    check({ area: AREA, property: 'validateOnionUrl-valid-hosts', campaign: 'config', baseRuns: 400, seedOffset: 40 }, arb, (c) => {
      let host = onionHostFor(c.key);
      let scheme: string = c.scheme; let userinfo = ''; let fragment = ''; let port: string = c.port; let path: string = c.path; let pad = '';
      let expected: 'accept' | 'reject' = 'accept';
      switch (c.mutation) {
        case 'userinfo': userinfo = 'user:pw@'; expected = 'reject'; break;
        case 'fragment': fragment = '#frag'; expected = 'reject'; break;
        case 'upper-host': host = host.toUpperCase(); expected = 'reject'; break;
        case 'upper-scheme': scheme = scheme.toUpperCase(); expected = 'reject'; break;
        // Either checksum byte, any single bit: a validator that compares only one of the two bytes is caught.
        case 'bad-checksum': host = onionHostFor(c.key, { flipChecksum: true, checksumByte: c.pick % 2 === 0 ? 0 : 1, checksumMask: 1 << (Math.floor(c.pick / 2) % 8) }); expected = 'reject'; break;
        case 'bad-version': host = onionHostFor(c.key, { version: 2 }); expected = 'reject'; break;
        case 'short': host = host.slice(1); expected = 'reject'; break;
        case 'v2': host = `${host.slice(0, 16)}.onion`; expected = 'reject'; break;
        case 'subdomain': host = `www.${host}`; expected = 'reject'; break;
        case 'trailing-dot': host = `${host}.`; expected = 'reject'; break; // URL keeps the trailing dot in hostname
        case 'percent': host = host.replace(/^./, (ch) => `%${ch.charCodeAt(0).toString(16)}`); expected = 'reject'; break;
        case 'leading-space': pad = ' '; expected = 'reject'; break;
        case 'ftp': scheme = 'ftp'; expected = 'reject'; break;
        case 'bad-port': port = [':65536', ':99999', ':x'][c.pick % 3] ?? ':x'; expected = 'reject'; break;
        case 'good-port': port = [':1', ':8443', ':65535'][c.pick % 3] ?? ':1'; break;
        case 'query': path = '?k=v'; break;
        case 'path': path = '/%41/..//x'; break;
        case undefined: break;
      }
      if (scheme === 'http' && !c.allowHttp) expected = 'reject';
      const raw = `${pad}${scheme}://${userinfo}${host}${port}${path}${fragment}`;
      let out: string | undefined;
      try { out = validateOnionUrl(raw, { allowHttp: c.allowHttp }); } catch (e) {
        expect((e as Error).name).toBe('NetTransportError');
        expect(leaks(e)).toBe(false);
      }
      tally.add('validateOnionUrl', out !== undefined);
      kinds.set(`${c.mutation ?? 'valid'}:${out === undefined ? 'rejected' : 'accepted'}`, (kinds.get(`${c.mutation ?? 'valid'}:${out === undefined ? 'rejected' : 'accepted'}`) ?? 0) + 1);
      expect(out !== undefined, `${expected} expected for ${c.mutation ?? 'valid'}: ${raw}`).toBe(expected === 'accept');
      if (out !== undefined) {
        const u = new URL(out);
        expect(isValidV3OnionHost(u.hostname)).toBe(true);
        expect(u.hostname).toBe(onionHostFor(c.key)); // the independent checksum implementation agrees with the module's
        expect(u.username + u.password + u.hash).toBe('');
        expect(u.protocol === 'https:' || (u.protocol === 'http:' && c.allowHttp)).toBe(true);
        expect(validateOnionUrl(out, { allowHttp: c.allowHttp })).toBe(out);
      }
    });
    const r = tally.flush('scanPrivacy/validateOnionUrl')['validateOnionUrl']!;
    recordExtra('validateOnionUrlOutcomes', Object.fromEntries([...kinds].sort()));
    expect(r.ratio, `acceptance ${r.accepted}/${r.total}`).toBeGreaterThanOrEqual(0.25);
    expect(r.ratio).toBeLessThanOrEqual(0.8);
    expect(r.total - r.accepted).toBeGreaterThan(0);
  });

  it('control: a validator that skips the checksum is flagged by the independent generator', () => {
    const pub = new Uint8Array(32).fill(7);
    expect(isValidV3OnionHost(onionHostFor(pub))).toBe(true);
    expect(isValidV3OnionHost(onionHostFor(pub, { flipChecksum: true }))).toBe(false);
    expect(isValidV3OnionHost(onionHostFor(pub, { flipChecksum: true, checksumByte: 1, checksumMask: 0x80 }))).toBe(false);
    expect(onionHostFor(pub, { flipChecksum: true, checksumByte: 1 })).not.toBe(onionHostFor(pub));
    expect(isValidV3OnionHost(onionHostFor(pub, { version: 2 }))).toBe(false);
    expect(() => validateOnionUrl(`https://${onionHostFor(pub, { flipChecksum: true })}/`)).toThrow();
    expect(validateOnionUrl(`https://${onionHostFor(pub)}/`)).toBe(`https://${onionHostFor(pub)}/`);
  });
});

describe('saved settings never fail open', () => {
  it('sanitize is idempotent, JSON-stable and only keeps in-range fields', () => {
    check({ area: AREA, property: 'sanitize-idempotent', campaign: 'config', baseRuns: 200, seedOffset: 3 }, rawAnyArb, (raw) => {
      const once = sanitizeScanPrivacy(raw);
      expect(sanitizeScanPrivacy(once)).toEqual(once);
      expect(JSON.parse(JSON.stringify(once))).toEqual(once);
      expect(sanitizeScanPrivacy(JSON.parse(JSON.stringify(once)))).toEqual(once);
      expect(TRANSPORTS).toContain(once.transport);
      expect(once.windowBlocks).toBeGreaterThanOrEqual(0);
      expect(once.jitterMinMs).toBeLessThanOrEqual(once.jitterMaxMs);
      expect('unreadable' in once).toBe(false);
      for (const [k, url] of Object.entries(once.endpoints)) { expect(k).toMatch(/^[1-9][0-9]{0,15}$/); expect(endpointViolations(url, once.transport)).toEqual([]); }
      for (const [k, url] of Object.entries(once.indexerUrls)) { expect(k).toMatch(/^[1-9][0-9]{0,15}$/); expect(indexerViolations(url, once.transport)).toEqual([]); }
    });
  });

  it('invalid, partial or unreadable stored text yields a blocked or explicitly requested route, never an unrequired Direct plan', () => {
    const storedText = fc.oneof(
      { weight: 5, arbitrary: rawAnyArb.map((v) => { try { return JSON.stringify(v) ?? 'null'; } catch { return 'null'; } }) },
      { weight: 2, arbitrary: fc.string({ unit: 'binary', maxLength: 200 }) },
      { weight: 1, arbitrary: fc.constantFrom('{"transport":"local-proxy","requireProxy":true}', '{"__proto__":{"transport":"local-proxy"}}', '{"transport":"direct","transport":"local-proxy"}', '[]', 'null', '{', '') },
      { weight: 1, arbitrary: fc.constant(null) },
      { weight: 1, arbitrary: fc.constant('THROW' as const) },
    );
    check({ area: AREA, property: 'load-fail-closed+plan', campaign: 'config', baseRuns: 200, seedOffset: 4 }, fc.tuple(storedText, chainArb), ([text, chain]) => {
      const storage = { getItem: (): string | null => { if (text === 'THROW') throw new Error(`denied ${MARKER}`); return text; }, setItem: (): void => undefined };
      const result = loadScanPrivacy(storage);
      expect(loadViolations({ text, result })).toEqual([]);
      expect(planViolations(result, planScan(result, chain))).toEqual([]);
      // Readable results are fixed points of sanitize: nothing in them was invented by the reader.
      if (result.unreadable !== true) expect(sanitizeScanPrivacy(result)).toEqual(result);
    });
  });

  it('planScan over arbitrary and structurally valid settings: every transport kind plans, the fail-closed oracle and an exact model hold per kind', () => {
    // Structurally valid settings for every transport kind (direct, tor-browser, local-proxy, with/without required private path,
    // endpoint, indexer), plus single faults, so ready plans exist for local-proxy and indexer and blocked plans carry every reason.
    const structured = fc.record({
      transport: fc.constantFrom(...TRANSPORTS), requireProxy: fc.boolean(), source: fc.constantFrom('rpc' as const, 'indexer' as const),
      endpoint: fc.constantFrom('none', 'valid', 'valid', 'valid', 'bad'), indexer: fc.constantFrom('none', 'valid', 'valid', 'valid', 'bad'),
      unreadable: fc.constantFrom(false, false, false, false, false, false, false, true),
      host: fc.domain(), port: fc.integer({ min: 1, max: 65535 }),
      // Indexer plans exist only on testnets: bias toward them, keep every chain reachable for the indexerChain refusal.
      chain: fc.oneof({ weight: 4, arbitrary: fc.constantFrom(...CHAINS.filter((c) => TESTNET_CHAIN_IDS.includes(c.chainId))) }, { weight: 1, arbitrary: chainArb }),
    }).map((r) => {
      const id = String(r.chain.chainId);
      const lp = r.transport === 'local-proxy';
      const ep = r.endpoint === 'none' ? undefined : r.endpoint === 'valid' ? (lp ? `http://127.0.0.1:${r.port}` : `https://${r.host}/rpc`) : (lp ? `https://${r.host}/rpc` : 'http://evil.example/rpc');
      const ix = r.indexer === 'none' ? undefined : r.indexer === 'valid' ? (lp ? `http://localhost:${r.port}/idx/` : `https://${r.host}/idx`) : (lp ? `https://${r.host}` : `https://${r.host}/?apikey=k`);
      const settings: ScanPrivacySettings = { ...DEFAULT_SCAN_PRIVACY, transport: r.transport, requireProxy: r.requireProxy, source: r.source, endpoints: ep === undefined ? {} : { [id]: ep }, indexerUrls: ix === undefined ? {} : { [id]: ix }, ...(r.unreadable ? { unreadable: true as const } : {}) };
      // Independent model of the planner (what a ready plan must look like, or why it must be blocked).
      const model = ((): { kind: 'ready' | 'blocked'; reason?: string } => {
        if (r.unreadable) return { kind: 'blocked', reason: 'settingsUnreadable' };
        if (r.requireProxy && r.transport === 'direct') return { kind: 'blocked', reason: 'requirePrivatePath' };
        if (r.endpoint === 'bad') return { kind: 'blocked', reason: 'endpoint' };
        if (lp && r.endpoint === 'none') return { kind: 'blocked', reason: 'proxyEndpoint' };
        if (r.source === 'indexer') {
          if (!TESTNET_CHAIN_IDS.includes(r.chain.chainId)) return { kind: 'blocked', reason: 'indexerChain' };
          if (r.indexer === 'none') return { kind: 'blocked', reason: 'indexerMissing' };
          if (r.indexer === 'bad') return { kind: 'blocked', reason: 'indexer' };
        }
        return { kind: 'ready' };
      })();
      return { settings, chain: r.chain, model, hasEndpoint: ep !== undefined };
    });
    const rawBased = fc.tuple(rawSettingsArb, chainArb, fc.boolean()).map(([raw, chain, markUnreadable]) => {
      const clean = sanitizeScanPrivacy(raw);
      return { settings: (markUnreadable ? { ...clean, unreadable: true as const } : clean), chain, model: undefined, hasEndpoint: false };
    });
    const kinds = new Map<string, number>();
    const label = (s: ScanPrivacySettings, plan: ScanPlan): string => {
      const head = `${s.transport}${s.requireProxy ? '+requirePrivatePath' : ''}${s.source === 'indexer' ? '+indexer' : ''}`;
      return plan.kind === 'ready' ? `${head} => ready(${plan.useSecondary ? 'with' : 'no'} second RPC${plan.endpoint === undefined ? '' : ', endpoint'}${plan.indexerUrl === undefined ? '' : ', indexerUrl'})` : `${head} => blocked(${plan.reasonMessage.key.replace('scanPrivacy.blocked.', '')})`;
    };
    check({ area: AREA, property: 'planScan-oracle', campaign: 'config', baseRuns: 300, seedOffset: 5 }, fc.oneof({ weight: 1, arbitrary: rawBased }, { weight: 4, arbitrary: structured }), ({ settings: s, chain, model, hasEndpoint }) => {
      const plan = planScan(s, chain);
      const key = label(s, plan);
      kinds.set(key, (kinds.get(key) ?? 0) + 1);
      expect(planViolations(s, plan)).toEqual([]);
      if (privatePathForbidsDirect(s) && plan.kind === 'ready') expect(plan.useSecondary).toBe(false);
      if (plan.kind === 'blocked') expect(JSON.stringify(plan)).not.toContain(MARKER);
      if (model !== undefined) {
        expect(plan.kind, `model says ${model.kind}${model.reason === undefined ? '' : `:${model.reason}`}`).toBe(model.kind);
        if (plan.kind === 'blocked' && model.reason !== undefined && ['settingsUnreadable', 'requirePrivatePath', 'proxyEndpoint', 'indexerChain', 'indexerMissing'].includes(model.reason)) expect(plan.reasonMessage.key).toBe(`scanPrivacy.blocked.${model.reason}`);
        if (plan.kind === 'ready') {
          expect(plan.endpoint !== undefined).toBe(hasEndpoint);
          expect(plan.indexerUrl !== undefined).toBe(s.source === 'indexer');
          expect(plan.useSecondary).toBe(!(s.requireProxy && s.transport === 'local-proxy'));
        }
      }
    }, () => ({ planKinds: kinds.size }));
    const readyKinds = [...kinds.keys()].filter((k) => k.includes('=> ready'));
    recordExtra('planScanKinds', Object.fromEntries([...kinds].sort()));
    // Every plan kind is produced: ready for each transport, with and without an indexer, with and without the second RPC.
    for (const needle of ['direct => ready(with', 'direct+indexer => ready(with', 'tor-browser => ready(with', 'tor-browser+indexer => ready(with', 'local-proxy => ready(with', 'local-proxy+requirePrivatePath => ready(no', 'local-proxy+indexer => ready(with', 'local-proxy+requirePrivatePath+indexer => ready(no']) {
      expect(readyKinds.some((k) => k.startsWith(needle)), `no ready plan of kind "${needle}"`).toBe(true);
    }
    for (const reason of ['settingsUnreadable', 'requirePrivatePath', 'proxyEndpoint', 'indexerChain', 'indexerMissing']) expect([...kinds.keys()].some((k) => k.endsWith(`blocked(${reason})`)), `no blocked plan "${reason}"`).toBe(true);
    expect(readyKinds.length).toBeGreaterThanOrEqual(8);
  });

  it('planScan over structured proxy-required settings never plans a direct second RPC or a missing proxy endpoint', () => {
    const structured = fc.record({
      transport: fc.constantFrom(...TRANSPORTS), requireProxy: fc.boolean(), source: fc.constantFrom('rpc' as const, 'indexer' as const), unreadable: fc.boolean(),
      endpoint: fc.constantFrom('', 'http://127.0.0.1:8545', 'http://localhost:8545/', 'https://scan.example.org', 'http://evil.example', 'https://u:p@scan.example.org'),
      indexer: fc.constantFrom('', 'http://127.0.0.1:9000', 'https://idx.example.org', 'http://idx.example.org'),
    });
    check({ area: AREA, property: 'planScan-structured', campaign: 'config', baseRuns: 100, seedOffset: 9 }, fc.tuple(structured, chainArb), ([r, chain]) => {
      const clean = sanitizeScanPrivacy({ transport: r.transport, requireProxy: r.requireProxy, source: r.source, endpoints: r.endpoint === '' ? {} : { [String(chain.chainId)]: r.endpoint }, indexerUrls: r.indexer === '' ? {} : { [String(chain.chainId)]: r.indexer } });
      const s: ScanPrivacySettings = r.unreadable ? { ...clean, unreadable: true } : clean;
      const plan = planScan(s, chain);
      expect(planViolations(s, plan)).toEqual([]);
      if (s.transport === 'local-proxy' && s.requireProxy && plan.kind === 'ready') { expect(plan.useSecondary).toBe(false); expect(plan.endpoint).toBeDefined(); }
    });
  });

  it('save then load round-trips every valid sanitized value and a refused save never throws', () => {
    check({ area: AREA, property: 'save-load-roundtrip', campaign: 'config', baseRuns: 100, seedOffset: 6 }, fc.tuple(rawSettingsArb, fc.constantFrom('ok', 'quota', 'throws-non-error', 'no-storage')), ([raw, mode]) => {
      const s = sanitizeScanPrivacy(raw);
      const map = new Map<string, string>();
      const storage = mode === 'no-storage' ? undefined : {
        getItem: (k: string): string | null => map.get(k) ?? null,
        setItem: (k: string, val: string): void => {
          if (mode === 'quota') throw new DOMException('full', 'QuotaExceededError');
          if (mode === 'throws-non-error') throw 'nope'; // eslint-disable-line @typescript-eslint/only-throw-error
          map.set(k, val);
        },
      };
      const ok = saveScanPrivacy(storage, s);
      expect(ok).toBe(mode === 'ok');
      const back = loadScanPrivacy(storage ?? { getItem: () => null, setItem: () => undefined });
      if (mode === 'ok') expect(back).toEqual(s);
      else expect(back).toEqual(DEFAULT_SCAN_PRIVACY);
      expect(map.has(SCAN_PRIVACY_KEY)).toBe(mode === 'ok');
    });
  });

  it('control: loadViolations and planViolations flag known-bad behaviour (direct fallback on garbage)', async () => {
    const direct = { ...DEFAULT_SCAN_PRIVACY };
    expect(loadViolations({ text: '{not json', result: direct })).not.toEqual([]);
    expect(loadViolations({ text: 'THROW', result: direct })).not.toEqual([]);
    expect(loadViolations({ text: '{"requireProxy":true,"transport":"tor-browser"}', result: direct })).not.toEqual([]);
    expect(loadViolations({ text: '{"transport":"banana"}', result: direct })).not.toEqual([]);
    const proxy: ScanPrivacySettings = { ...DEFAULT_SCAN_PRIVACY, transport: 'local-proxy', requireProxy: true, endpoints: { 84532: 'http://127.0.0.1:8545/' } };
    const leaky: ScanPlan = { kind: 'ready', endpoint: undefined, allowLoopbackHttp: true, useSecondary: true, indexerUrl: undefined, window: { windowBlocks: 0, jitterMs: [0, 0] } };
    expect(planViolations(proxy, leaky).length).toBeGreaterThanOrEqual(2);
    expect(planViolations({ ...DEFAULT_SCAN_PRIVACY, requireProxy: true }, leaky)).not.toEqual([]);
    // A reader that falls back to the defaults on invalid JSON is caught by the generated property, not only by hand-picked samples.
    const badLoad = (text: string): ScanPrivacySettings => { try { return sanitizeScanPrivacy(JSON.parse(text)); } catch { return DEFAULT_SCAN_PRIVACY; } };
    await expectDetected(fc.constantFrom('{', '', 'nope', '[1', '{"requireProxy":true,"transport":"local-proxy"'), (text) => {
      const v = loadViolations({ text, result: badLoad(text) });
      if (v.length > 0) throw new Error(v.join());
    });
  });
});

describe('oversized and deeply nested saved input is rejected in bounded time', () => {
  const MIB = 1024 * 1024;
  const deepArray = (depth: number): string => '['.repeat(depth) + ']'.repeat(depth);
  const deepObject = (depth: number): string => '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
  const huge = fc.constantFrom(
    () => 'https://' + 'a'.repeat(MIB) + '.example/',
    () => 'https://rpc.example/' + 'p'.repeat(MIB),
    () => 'https://u:' + 'x'.repeat(MIB) + '@rpc.example/',
    () => ' '.repeat(MIB) + 'https://rpc.example/',
    () => '\u0000'.repeat(MIB),
  );
  it('1 MiB URL strings fail closed or validate quickly, with typed errors', () => {
    check({ area: AREA, property: 'oversize-url', campaign: 'config', baseRuns: 20, seedOffset: 7 }, fc.tuple(huge, fc.constantFrom(...TRANSPORTS)), ([make, transport]) => {
      const raw = make();
      for (const fn of [checkScanEndpoint, checkIndexerUrl]) {
        const { ms } = timed(() => { try { fn(raw, transport); } catch (e) { expect(typed(e)).toBe(true); } });
        expect(ms).toBeLessThan(2000);
      }
      const settings = { transport, endpoints: { 84532: raw }, indexerUrls: { 84532: raw }, source: 'indexer', requireProxy: true };
      const { out, ms } = timed(() => planScan(sanitizeScanPrivacy(settings), CHAINS.find((c) => c.chainId === 84532)!));
      expect(ms).toBeLessThan(4000);
      expect(planViolations(sanitizeScanPrivacy(settings), out)).toEqual([]);
    });
  });
  it('1 MiB stored text and 50,000-deep nesting never throw and never plan a direct scan', () => {
    const chain = CHAINS.find((c) => c.chainId === 84532)!;
    check({ area: AREA, property: 'oversize-storage', campaign: 'config', baseRuns: 20, seedOffset: 8 }, fc.constantFrom(
      () => '{"transport":"direct","pad":"' + 'x'.repeat(MIB) + '"}',
      () => '{"endpoints":{"84532":"' + 'x'.repeat(MIB) + '"}}',
      () => '{"endpoints":{"' + '9'.repeat(MIB) + '":"https://rpc.example/"}}',
      () => deepArray(50_000),
      () => deepObject(50_000),
      () => '{"requireProxy":true,"x":' + deepArray(50_000) + '}',
      () => 'x'.repeat(MIB),
    ), (make) => {
      const text = make();
      const { out: result, ms } = timed(() => loadScanPrivacy({ getItem: () => text, setItem: () => undefined }));
      expect(ms).toBeLessThan(3000);
      expect(loadViolations({ text, result })).toEqual([]);
      expect(planViolations(result, planScan(result, chain))).toEqual([]);
    });
  });
  it('control: a slow validator is flagged by the time oracle', () => {
    const slow = (): void => { const end = performance.now() + 30; while (performance.now() < end) { /* spin */ } };
    expect(timed(slow).ms).toBeGreaterThan(25);
  });
});
