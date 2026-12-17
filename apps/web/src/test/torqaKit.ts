import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fc from 'fast-check';

/**
 * Shared helpers for the *.torqa.test.ts fuzz and model-stress suites (Tor privacy QA, milestones G and H).
 * Scale: GP_TORQA_SCALE (default 1, CI-friendly). Scale 50 reaches the full campaign budgets
 * (>= 50,000 configuration cases, >= 20,000 consent/cancellation sequences, >= 20,000 storage+session sequences,
 * >= 10,000 network-fault sequences, >= 10,000 stress operations). Counts are the numRuns fast-check actually executed.
 * GP_TORQA_REPORT=<path> writes a JSON report (only then); otherwise nothing is written. The report is per run (see RUN_ID):
 * a reused path is replaced on the first write of a new run. It lists executed counts per property and acceptance ratios.
 */
export type Campaign = 'config' | 'consent' | 'storage-session' | 'network-fault' | 'stress-ops';

const parsedScale = Number(process.env['GP_TORQA_SCALE'] ?? '1');
export const SCALE = Number.isFinite(parsedScale) && parsedScale >= 1 ? Math.floor(parsedScale) : 1;
/** Fixed base seed; every property derives its seed from this plus its own offset. */
export const BASE_SEED = 20261209;
export const runsFor = (base: number): number => Math.max(1, Math.round(base * SCALE));

export interface Executed { readonly area: string; readonly property: string; readonly campaign: Campaign; readonly numRuns: number; readonly seed: number; readonly ops?: number }

const REPORT = process.env['GP_TORQA_REPORT'];
/**
 * Identifies one campaign run. vitest workers of one run share a parent process; an explicit GP_TORQA_RUN_ID wins.
 * A report whose runId differs is a leftover of an earlier run and is replaced (truncated) on first write, so a reused
 * report path never doubles counts.
 */
export const RUN_ID = process.env['GP_TORQA_RUN_ID'] ?? `ppid-${process.ppid}`;

interface Report { runId: string; scale: number; baseSeed: number; executed: Executed[]; propertyTotals: Record<string, { numRuns: number; campaign: Campaign }>; acceptance: Record<string, Ratio>; [key: string]: unknown }
export interface Ratio { readonly accepted: number; readonly total: number; readonly ratio: number }

function withLock<T>(path: string, fn: () => T): T {
  const lock = `${path}.lock`;
  const until = Date.now() + 10_000;
  for (;;) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch { if (Date.now() > until) throw new Error('torqa report lock timeout'); }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

function update(fn: (doc: Report) => void): void {
  if (REPORT === undefined || REPORT === '') return;
  withLock(REPORT, () => {
    let doc: Report = { runId: RUN_ID, scale: SCALE, baseSeed: BASE_SEED, executed: [], propertyTotals: {}, acceptance: {} };
    try {
      const prev = JSON.parse(fs.readFileSync(REPORT, 'utf8')) as Report;
      if (prev.runId === RUN_ID) doc = prev; // same run: keep what the other test files wrote; any other run: start fresh
    } catch { /* first writer */ }
    fn(doc);
    fs.writeFileSync(REPORT, JSON.stringify(doc, null, 2));
  });
}

/** Appends one executed-count record to the JSON report (only when GP_TORQA_REPORT is set) and updates per-property totals. */
export function record(entry: Executed): void {
  update((doc) => {
    doc.executed.push(entry);
    const key = `${entry.area}/${entry.property}`;
    const t = doc.propertyTotals[key] ?? { numRuns: 0, campaign: entry.campaign };
    t.numRuns += entry.numRuns;
    doc.propertyTotals[key] = t;
  });
}

export function recordExtra(key: string, value: unknown): void {
  update((doc) => { doc[key] = value; });
}

/** Records how many generated inputs a validator accepted: a property that only ever rejects proves little. */
export function recordAcceptance(name: string, accepted: number, total: number): Ratio {
  const r: Ratio = { accepted, total, ratio: total === 0 ? 0 : accepted / total };
  update((doc) => { doc.acceptance[name] = r; });
  return r;
}

export interface PropOptions { readonly area: string; readonly property: string; readonly campaign: Campaign; readonly baseRuns: number; readonly seedOffset: number }

/** Synchronous property; fails with fast-check's shrunk counterexample report. Returns the executed count. */
export function check<T>(o: PropOptions, arb: fc.Arbitrary<T>, predicate: (value: T) => void, extra?: () => Record<string, number>): number {
  const seed = BASE_SEED + o.seedOffset;
  const details = fc.check(fc.property(arb, (v) => { predicate(v); }), { numRuns: runsFor(o.baseRuns), seed });
  record({ area: o.area, property: o.property, campaign: o.campaign, numRuns: details.numRuns, seed, ...(extra?.() ?? {}) });
  if (details.failed) throw new Error(fc.defaultReportMessage(details));
  return details.numRuns;
}

export async function checkAsync<T>(o: PropOptions, arb: fc.Arbitrary<T>, predicate: (value: T) => Promise<void>, extra?: () => Record<string, number>): Promise<number> {
  const seed = BASE_SEED + o.seedOffset;
  const details = await fc.check(fc.asyncProperty(arb, async (v) => { await predicate(v); }), { numRuns: runsFor(o.baseRuns), seed });
  record({ area: o.area, property: o.property, campaign: o.campaign, numRuns: details.numRuns, seed, ...(extra?.() ?? {}) });
  if (details.failed) throw new Error(fc.defaultReportMessage(details));
  return details.numRuns;
}

/** Positive control: the property must FAIL for a deliberately broken subject (proves the oracle can see the defect). */
export async function expectDetected<T>(arb: fc.Arbitrary<T>, predicate: (value: T) => void | Promise<void>, seed = BASE_SEED, runs = 300): Promise<void> {
  const details = await fc.check(fc.asyncProperty(arb, async (v) => { await predicate(v); }), { numRuns: runs, seed });
  if (!details.failed) throw new Error('positive control: oracle failed to flag the known-bad subject');
}

export const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

/** Marker embedded in generated secrets so "error text never echoes the input" is checkable without false positives. */
export const MARKER = 'zq9SECRETmarker';
export const leaks = (e: unknown): boolean => {
  const parts = [e instanceof Error ? e.message : String(e), e instanceof Error ? e.name : '', JSON.stringify(e, Object.getOwnPropertyNames(e))];
  return parts.some((p) => p.includes(MARKER));
};

// ---------------------------------------------------------------------------------------------- shared generators
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
function base32(bytes: Uint8Array): string {
  let bits = 0; let acc = 0; let out = '';
  for (const b of bytes) {
    acc = (acc << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; out += B32[(acc >> bits) & 31]; }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}
/**
 * Builds a v3 onion hostname from a 32-byte key with an independently implemented checksum (rend-spec: SHA3-256(".onion checksum" | pubkey | 0x03)[0..2]).
 * `flipChecksum` corrupts checksum byte `checksumByte` (default 0) with `checksumMask` (default 1), so both checksum bytes can be wrong.
 */
export function onionHostFor(pubkey: Uint8Array, opts: { readonly version?: number; readonly flipChecksum?: boolean; readonly checksumByte?: 0 | 1; readonly checksumMask?: number } = {}): string {
  const version = opts.version ?? 3;
  const sum = createHash('sha3-256').update(Buffer.concat([Buffer.from('.onion checksum'), pubkey, Buffer.from([3])])).digest();
  const raw = new Uint8Array(35);
  raw.set(pubkey, 0);
  const flip = opts.flipChecksum === true ? ((opts.checksumMask ?? 1) & 0xff) || 1 : 0;
  raw[32] = (sum[0] ?? 0) ^ ((opts.checksumByte ?? 0) === 0 ? flip : 0);
  raw[33] = (sum[1] ?? 0) ^ (opts.checksumByte === 1 ? flip : 0);
  raw[34] = version;
  return `${base32(raw)}.onion`;
}
export const pubkeyArb: fc.Arbitrary<Uint8Array> = fc.uint8Array({ minLength: 32, maxLength: 32 });
/** Valid v3 onion hosts (random public key + correct checksum + version 3). */
export const validOnionHostArb: fc.Arbitrary<string> = pubkeyArb.map((k) => onionHostFor(k));

export type Mutation = 'userinfo' | 'fragment' | 'bad-port' | 'ipv6' | 'idn' | 'whitespace' | 'upper-scheme' | 'trailing-dot' | 'percent' | 'query' | 'scheme' | 'other-host' | 'empty-host' | 'path-dots';
export const MUTATIONS: readonly Mutation[] = ['userinfo', 'fragment', 'bad-port', 'ipv6', 'idn', 'whitespace', 'upper-scheme', 'trailing-dot', 'percent', 'query', 'scheme', 'other-host', 'empty-host', 'path-dots'];
export interface UrlParts { scheme: string; host: string; port: string; path: string; query: string; fragment: string; userinfo: string; pad: string }
export const joinUrl = (p: UrlParts): string => `${p.pad}${p.scheme}://${p.userinfo}${p.host}${p.port}${p.path}${p.query}${p.fragment}${p.pad}`;
/** Applies exactly one mutation to otherwise valid parts. Several are still accepted by lenient validators on purpose (e.g. percent-encoded path, upper-case scheme). */
export function mutate(p: UrlParts, m: Mutation, pick: number): UrlParts {
  const q = { ...p };
  switch (m) {
    case 'userinfo': q.userinfo = ['user:pw@', 'u@', ':@', '%40@'][pick % 4] ?? 'u@'; break;
    case 'fragment': q.fragment = ['#frag', '#', '#x?y'][pick % 3] ?? '#'; break;
    case 'bad-port': q.port = [':0', ':65536', ':99999', ':x', ':-1', ':80', ':8545', ':443'][pick % 8] ?? ':x'; break;
    case 'ipv6': q.host = ['[::1]', '[::ffff:7f00:1]', '[2001:db8::1]', '[::]'][pick % 4] ?? '[::1]'; break;
    case 'idn': q.host = ['xn--e1afmkfd.example', 'bücher.example', 'exаmple.org', 'xn--bcher-kva.example'][pick % 4] ?? 'xn--e1afmkfd.example'; break;
    case 'whitespace': q.pad = [' ', '\t\n', '  ', ' '][pick % 4] ?? ' '; break;
    case 'upper-scheme': q.scheme = q.scheme.toUpperCase(); break;
    case 'trailing-dot': q.host = `${q.host}.`; break;
    case 'percent': if (pick % 2 === 0) q.path = `${q.path}%2e%2e/%41`; else q.host = q.host.replace(/^./, (c) => `%${c.charCodeAt(0).toString(16)}`); break;
    case 'query': q.query = ['?apikey=k', '?', '?a=1&b=2'][pick % 3] ?? '?'; break;
    case 'scheme': q.scheme = ['http', 'ftp', 'file', 'javascript', 'ws', 'wss', 'data'][pick % 7] ?? 'ftp'; break;
    case 'other-host': q.host = ['example.org', '127.0.0.1', 'localhost', '10.0.0.1', '192.168.0.1'][pick % 5] ?? 'example.org'; break;
    case 'empty-host': q.host = ''; break;
    case 'path-dots': q.path = ['/a/../b', '//', '/./', '/..'][pick % 4] ?? '//'; break;
  }
  return q;
}
/** Tallies accepted/total per name so a property can prove it exercised both outcomes. */
export class Tally {
  private readonly m = new Map<string, { accepted: number; total: number }>();
  add(name: string, accepted: boolean): void { const e = this.m.get(name) ?? { accepted: 0, total: 0 }; e.total++; if (accepted) e.accepted++; this.m.set(name, e); }
  get(name: string): Ratio { const e = this.m.get(name) ?? { accepted: 0, total: 0 }; return { ...e, ratio: e.total === 0 ? 0 : e.accepted / e.total }; }
  names(): string[] { return [...this.m.keys()].sort(); }
  /** Records every name's ratio in the report under `${prefix}/${name}` and returns them. */
  flush(prefix: string): Record<string, Ratio> { return Object.fromEntries(this.names().map((n) => [n, recordAcceptance(`${prefix}/${n}`, this.get(n).accepted, this.get(n).total)])); }
}
