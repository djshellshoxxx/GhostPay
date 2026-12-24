import fc from 'fast-check';
import { writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { AmountBlurError } from './errors.js';
import {
  MAX_GROUP_CANDIDATES,
  MAX_GROUP_PARTS,
  MAX_PAYMENT_ID_LENGTH,
  MAX_RETURNED_CANDIDATES,
  matchSplitGroup,
  type FoundPayment,
  type GroupMatch,
  type GroupQuery,
} from './group.js';

/** Mutants killed by a deterministic hand-built case rather than by the random corpus. */
const KILLED_BY_HAND_BUILT: ReadonlySet<Mutation> = new Set<Mutation>(['includeZeroNet']);

/** Locale-independent order (UTF-16 code units), the ordering matchSplitGroup uses since #912. */
const codeUnitCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// GP-AMTSHAPE-FINAL seeded fuzz campaign: matchSplitGroup against an independent recursive oracle.
// Default budgets are 1/25 of the full campaign (AMTSHAPE_FUZZ=full). Synthetic data only, fixed seeds.
// Evidence and rationale: docs/handoffs/GP-AMTSHAPE-FINAL/FUZZ.md.

const FULL = process.env.AMTSHAPE_FUZZ === 'full';
const budget = (full: number): number => (FULL ? full : Math.ceil(full / 25));
const LONG = FULL ? 3_600_000 : 60_000;

const N_DIFF = budget(10_000);
const N_WORST = budget(1_000);
const N_INVALID = budget(2_000);

const report: Record<string, unknown> = {};
const started = Date.now();

function campaign<T>(label: string, seed: number, runs: number, arb: fc.Arbitrary<T>, body: (v: T) => void): number {
  let executions = 0;
  const t0 = Date.now();
  fc.assert(
    fc.property(arb, (v) => {
      executions += 1;
      body(v);
    }),
    { seed, numRuns: runs },
  );
  expect(executions).toBe(runs);
  report[label] = { seed, numRuns: runs, executions, ms: Date.now() - t0 };
  return executions;
}

afterAll(() => {
  if (FULL) {
    report['totalMs'] = Date.now() - started;
    const text = JSON.stringify(report, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2);
    console.log(`AMTSHAPE_FUZZ matching ${text}`);
    const dir = process.env['AMTSHAPE_FUZZ_REPORT'];
    if (dir !== undefined && dir !== '') writeFileSync(`${dir}/matching.json`, text);
  }
});

// ---------------------------------------------------------------------------------------------
// Independent oracle (recursive combination enumeration; no bitmasks, no shared code with group.ts)
// ---------------------------------------------------------------------------------------------

type Mutation =
  | 'none'
  | 'nonMinimal'
  | 'looseMinimal'
  | 'tolExclusive'
  | 'windowStrict'
  | 'oldestFirst'
  | 'caseSensitiveToken'
  | 'cap255'
  | 'includeZeroNet'
  | 'minPartsIgnored'
  | 'sizeOnlyOrder'
  | 'maxParts9'
  | 'noTruncatedFlag'
  | 'idTieDescending'
  | 'sumBelowExpectedAllowed'
  | 'cap257';

const MUTATIONS: readonly Mutation[] = [
  'nonMinimal',
  'looseMinimal',
  'tolExclusive',
  'windowStrict',
  'oldestFirst',
  'caseSensitiveToken',
  'cap255',
  'cap257',
  'includeZeroNet',
  'minPartsIgnored',
  'sizeOnlyOrder',
  'maxParts9',
  'noTruncatedFlag',
  'idTieDescending',
  'sumBelowExpectedAllowed',
];

function oracleMatch(found: readonly FoundPayment[], q: GroupQuery, mut: Mutation = 'none'): GroupMatch {
  const token = q.token.toLowerCase();
  const minParts = mut === 'minPartsIgnored' ? 1 : (q.minParts ?? 2);
  const maxParts = mut === 'maxParts9' ? 9 : 8;
  const cap = mut === 'cap255' ? 255 : mut === 'cap257' ? 257 : 256;
  // Pool: same token (case-insensitive), positive net; most recent first, ties by id ascending.
  const pool = found.filter((p) => (mut === 'caseSensitiveToken' ? p.token === q.token : p.token.toLowerCase() === token) && (mut === 'includeZeroNet' ? p.net >= 0n : p.net > 0n));
  const idBefore = (a: string, b: string): boolean => (mut === 'idTieDescending' ? a > b : a < b);
  const older = (a: FoundPayment, b: FoundPayment): boolean => a.blockTime < b.blockTime || (a.blockTime === b.blockTime && !idBefore(a.id, b.id));
  // insertion sort: "a goes before b" is the strict order, written out explicitly
  const ordered: FoundPayment[] = [];
  for (const p of pool) {
    let at = ordered.length;
    for (let i = 0; i < ordered.length; i += 1) {
      if (older(ordered[i] as FoundPayment, p)) {
        at = i;
        break;
      }
    }
    ordered.splice(at, 0, p);
  }
  const truncatedReal = ordered.length > MAX_GROUP_CANDIDATES;
  const cand = mut === 'oldestFirst' ? ordered.slice(-MAX_GROUP_CANDIDATES) : ordered.slice(0, MAX_GROUP_CANDIDATES);
  const hi = (q.expectedNet * BigInt(10_000 + q.toleranceBps)) / 10_000n;
  const lo = mut === 'sumBelowExpectedAllowed' ? q.expectedNet - 1n : q.expectedNet;
  const sets: string[][] = [];

  const consider = (chosen: readonly FoundPayment[], sum: bigint, minNet: bigint, tMin: number, tMax: number): void => {
    if (chosen.length < minParts) return;
    if (sum < lo) return;
    if (mut === 'tolExclusive' ? sum >= hi : sum > hi) return;
    if (mut === 'windowStrict' ? tMax - tMin >= q.windowSec : tMax - tMin > q.windowSec) return;
    const rest = sum - minNet;
    if (mut === 'looseMinimal') {
      if (rest > q.expectedNet) return;
    } else if (mut !== 'nonMinimal' && rest >= q.expectedNet) return;
    sets.push(chosen.map((c) => c.id).sort());
  };
  const extend = (start: number, chosen: FoundPayment[], sum: bigint, minNet: bigint, tMin: number, tMax: number): void => {
    for (let j = start; j < cand.length; j += 1) {
      const c = cand[j] as FoundPayment;
      const s2 = sum + c.net;
      const lo2 = Math.min(tMin, c.blockTime);
      const hi2 = Math.max(tMax, c.blockTime);
      const mn = chosen.length === 0 || c.net < minNet ? c.net : minNet;
      // Prunes (valid because nets are >= 0 and spread only grows): a superset can never qualify again.
      if (s2 > hi) continue;
      if (hi2 - lo2 > q.windowSec) continue;
      chosen.push(c);
      consider(chosen, s2, mn, lo2, hi2);
      if (chosen.length < maxParts) extend(j + 1, chosen, s2, mn, lo2, hi2);
      chosen.pop();
    }
  };
  extend(0, [], 0n, 0n, Infinity, -Infinity);

  const keyed = sets.map((ids) => ({ ids, key: ids.join('\u0000') }));
  keyed.sort((a, b) => (mut === 'sizeOnlyOrder' ? codeUnitCompare(a.key, b.key) : a.ids.length - b.ids.length || codeUnitCompare(a.key, b.key)));
  const capped = keyed.length > cap;
  const out = (capped ? keyed.slice(0, cap) : keyed).map((x) => x.ids);
  return { candidates: out, truncated: mut === 'noTruncatedFlag' ? false : truncatedReal, capped };
}

const canon = (m: GroupMatch): string => JSON.stringify([m.candidates, m.truncated, m.capped]);

// ---------------------------------------------------------------------------------------------
// Corpus generator
// ---------------------------------------------------------------------------------------------

interface Case {
  readonly found: readonly FoundPayment[];
  readonly q: GroupQuery;
}

const TOKENS = ['0xTok', '0xtok', '0XTOK', '0xOther', '0xotHer'] as const;
const caseify = (s: string, mask: number): string => [...s].map((ch, i) => ((mask >> (i % 20)) & 1 ? ch.toUpperCase() : ch.toLowerCase())).join('');

const entryArb = fc.record({
  net: fc.integer({ min: 0, max: 4 }),
  netBig: fc.bigInt({ min: 0n, max: 10n ** 12n }),
  netLog: fc.integer({ min: 0, max: 40 }),
  t: fc.integer({ min: 0, max: 20 }),
  // Non-negative: matchSplitGroup refuses negative block times since #912 (chain timestamps are unsigned);
  // the negative case is covered by the explicit refusal test below.
  tFrac: fc.double({ min: 0, max: 1000, noNaN: true, noDefaultInfinity: true }),
  tok: fc.integer({ min: 0, max: 9 }),
  mask: fc.integer({ min: 0, max: 0xfffff }),
});

const caseArb: fc.Arbitrary<Case> = fc
  .record({
    kind: fc.integer({ min: 0, max: 3 }),
    size: fc.oneof(fc.integer({ min: 0, max: 20 }), fc.integer({ min: 12, max: 20 })),
    entries: fc.array(entryArb, { minLength: 20, maxLength: 20 }),
    expected: fc.integer({ min: 1, max: 40 }),
    expectedBig: fc.bigInt({ min: 1n, max: 10n ** 12n }),
    tol: fc.oneof(fc.constantFrom(0, 0, 1, 100, 5000, 10_000), fc.integer({ min: 0, max: 10_000 })),
    window: fc.oneof(fc.integer({ min: 0, max: 30 }), fc.constantFrom(0, 1, 365 * 86_400)),
    minParts: fc.option(fc.integer({ min: 1, max: 8 }), { nil: undefined }),
    qTok: fc.integer({ min: 0, max: 2 }),
    chainId: fc.constantFrom(31337, 11155111, 84532),
  })
  .map((r) => {
    const found: FoundPayment[] = r.entries.slice(0, r.size).map((e, i) => {
      let net: bigint;
      let blockTime: number;
      if (r.kind === 0) {
        net = BigInt(e.net);
        blockTime = e.t;
      } else if (r.kind === 1) {
        net = e.netBig >> BigInt(e.netLog % 40);
        blockTime = e.tFrac;
      } else if (r.kind === 2) {
        net = BigInt(e.net + (e.t % 3));
        blockTime = e.t % 4; // heavy blockTime ties
      } else {
        net = BigInt(1 + (e.net % 2)); // worst-case-ish: tiny equal nets, everything matches
        blockTime = 5;
      }
      // Mostly the query token (any case); some other token.
      const token = e.tok < 7 ? (TOKENS[e.tok % 3] as string) : (TOKENS[3 + (e.tok % 2)] as string);
      return { id: caseify(`0xid${i}`, e.mask), token, net, blockTime };
    });
    const dense = r.kind === 0 || r.kind === 2 || r.kind === 3;
    const q: GroupQuery = {
      chainId: r.chainId,
      token: TOKENS[r.qTok] as string,
      expectedNet: dense ? BigInt(r.kind === 3 ? 3 + (r.expected % 6) : r.expected) : r.expectedBig,
      toleranceBps: r.tol,
      windowSec: r.kind === 3 ? 365 * 86_400 : r.window,
      ...(r.minParts === undefined ? {} : { minParts: r.minParts }),
    };
    return { found, q };
  });

function contractViolations(c: Case, m: GroupMatch): string[] {
  const v: string[] = [];
  const byId = new Map(c.found.map((p) => [p.id, p]));
  const hi = (c.q.expectedNet * BigInt(10_000 + c.q.toleranceBps)) / 10_000n;
  const seenSets = new Set<string>();
  let prevSize = 0;
  let prevKey = '';
  if (m.candidates.length > MAX_RETURNED_CANDIDATES) v.push('more than 256 candidates');
  if (m.capped && m.candidates.length !== MAX_RETURNED_CANDIDATES) v.push('capped but not 256');
  for (const ids of m.candidates) {
    if (new Set(ids).size !== ids.length) v.push(`repeated id inside ${ids.join(',')}`);
    const parts: FoundPayment[] = [];
    for (const id of ids) {
      const p = byId.get(id);
      if (p === undefined) v.push(`candidate id ${id} not in input`);
      else parts.push(p);
    }
    if (parts.length !== ids.length) continue;
    const key = ids.join('\u0000');
    if (seenSets.has(key)) v.push('duplicate candidate');
    seenSets.add(key);
    if (ids.length < Math.max(1, c.q.minParts ?? 2) || ids.length > MAX_GROUP_PARTS) v.push(`size ${ids.length} out of range`);
    if ([...ids].sort().join('\u0000') !== key) v.push('candidate ids not sorted');
    if (ids.length < prevSize || (ids.length === prevSize && codeUnitCompare(key, prevKey) < 0)) v.push('candidates not ordered by size then key');
    prevSize = ids.length;
    prevKey = key;
    const sum = parts.reduce((a, p) => a + p.net, 0n);
    const minNet = parts.reduce((a, p) => (p.net < a ? p.net : a), parts[0]!.net);
    const times = parts.map((p) => p.blockTime);
    if (parts.some((p) => p.token.toLowerCase() !== c.q.token.toLowerCase())) v.push('token mismatch');
    if (parts.some((p) => p.net <= 0n)) v.push('non-positive net member');
    if (sum < c.q.expectedNet || sum > hi) v.push(`sum ${sum} outside [${c.q.expectedNet}, ${hi}]`);
    if (Math.max(...times) - Math.min(...times) > c.q.windowSec) v.push('spread above window');
    if (sum - minNet >= c.q.expectedNet) v.push('not minimal');
  }
  return v;
}

describe('matching fuzz: differential against an independent recursive oracle', () => {
  it(
    `matchSplitGroup equals the oracle on ${N_DIFF} generated cases; every candidate satisfies the contract on its own; mutated oracles are all detected`,
    () => {
      const kills = new Map<string, number>();
      let nonEmpty = 0;
      let truncatedCases = 0;
      let cappedCases = 0;
      let emptyPool = 0;
      let maxCandidates = 0;
      let totalCandidates = 0;
      let minPartsOne = 0;
      campaign('differential', 0xb10c_0001, N_DIFF, caseArb, (c) => {
        const real = matchSplitGroup(c.found, c.q);
        const oracle = oracleMatch(c.found, c.q);
        expect(canon(real)).toBe(canon(oracle));
        expect(contractViolations(c, real)).toEqual([]);
        expect(Object.isFrozen(real.candidates) || Array.isArray(real.candidates)).toBe(true);
        if (real.candidates.length > 0) nonEmpty += 1;
        if (real.truncated) truncatedCases += 1;
        if (real.capped) cappedCases += 1;
        if (c.found.length === 0) emptyPool += 1;
        if (c.q.minParts === 1) minPartsOne += 1;
        maxCandidates = Math.max(maxCandidates, real.candidates.length);
        totalCandidates += real.candidates.length;
        // Mutation check: the same corpus against deliberately broken oracles must expose a difference.
        for (const m of MUTATIONS) {
          if (canon(oracleMatch(c.found, c.q, m)) !== canon(real)) kills.set(m, (kills.get(m) ?? 0) + 1);
        }
      });
      report['differentialCoverage'] = { nonEmpty, truncatedCases, cappedCases, emptyPool, minPartsOne, maxCandidates, totalCandidates };
      const killTable: Record<string, string> = {};
      for (const m of MUTATIONS) killTable[m] = `${kills.get(m) ?? 0}/${N_DIFF}`;
      report['mutantKills'] = killTable;
      // Non-vacuity of the corpus.
      expect(nonEmpty).toBeGreaterThan(N_DIFF / 10);
      expect(truncatedCases).toBeGreaterThan(0);
      expect(cappedCases).toBeGreaterThan(0);
      // includeZeroNet only differs when zero-net payments crowd valid ones out of the 16 searched, which the
      // random corpus hits rarely (about 1 in 300 cases); it is killed deterministically in the hand-built test.
      for (const m of MUTATIONS) {
        if (!KILLED_BY_HAND_BUILT.has(m)) expect(kills.get(m) ?? 0, `mutant ${m} survived the corpus`).toBeGreaterThan(0);
      }
    },
    LONG,
  );

  it('hand-built corpus: oracle and implementation agree on tie-break, truncation and cap boundaries; positive control', () => {
    const mk = (id: string, net: bigint, t: number, token = '0xTok'): FoundPayment => ({ id, token, net, blockTime: t });
    const q: GroupQuery = { chainId: 84532, token: '0xTOK', expectedNet: 10n, toleranceBps: 0, windowSec: 100 };
    // tie on blockTime, id order decides which 16 are searched (17 payments).
    const seventeen = Array.from({ length: 17 }, (_, i) => mk(`p${String(i).padStart(2, '0')}`, 1n, 50));
    const r17 = matchSplitGroup(seventeen, { ...q, expectedNet: 2n });
    expect(r17.truncated).toBe(true);
    expect(canon(r17)).toBe(canon(oracleMatch(seventeen, { ...q, expectedNet: 2n })));
    expect(r17.candidates.flat()).not.toContain('p16'); // the id-ordered last of the tied block time is dropped
    // exactly 256 matches is not capped, 257 is.
    const sixteen = Array.from({ length: 16 }, (_, i) => mk(`q${i.toString(16)}`, 1n, 1));
    const c2 = matchSplitGroup(sixteen, { ...q, expectedNet: 2n }); // C(16,2) = 120 sets
    expect(c2.candidates.length).toBe(120);
    expect(c2.capped).toBe(false);
    const c3 = matchSplitGroup(sixteen, { ...q, expectedNet: 3n }); // C(16,3) = 560 sets
    expect(c3.capped).toBe(true);
    expect(c3.candidates.length).toBe(MAX_RETURNED_CANDIDATES);
    expect(canon(c3)).toBe(canon(oracleMatch(sixteen, { ...q, expectedNet: 3n })));
    // positive control: a non-minimal oracle differs on a case with an extra-large member.
    const nm = [mk('a', 9n, 1), mk('b', 2n, 1), mk('c', 1n, 1)];
    const qn: GroupQuery = { ...q, expectedNet: 10n, toleranceBps: 2000 };
    const real = matchSplitGroup(nm, qn);
    expect(real.candidates).toEqual([['a', 'b'], ['a', 'c']]); // {a,b,c} = 12 is in range but not minimal
    expect(canon(oracleMatch(nm, qn))).toBe(canon(real));
    expect(canon(oracleMatch(nm, qn, 'nonMinimal'))).not.toBe(canon(real));
    // positive control for includeZeroNet: 16 newer zero-net payments must not push the two real parts out.
    const crowd = [...Array.from({ length: 16 }, (_, i) => mk(`z${i.toString(16)}`, 0n, 90)), mk('x', 1n, 10), mk('y', 1n, 11)];
    const qz: GroupQuery = { ...q, expectedNet: 2n };
    const rz = matchSplitGroup(crowd, qz);
    expect(rz.candidates).toEqual([['x', 'y']]);
    expect(rz.truncated).toBe(false);
    expect(canon(oracleMatch(crowd, qz))).toBe(canon(rz));
    for (const m of KILLED_BY_HAND_BUILT) expect(canon(oracleMatch(crowd, qz, m)), `mutant ${m} survived`).not.toBe(canon(rz));
  });
});

describe('matching fuzz: resource bounds and input validation', () => {
  const worstArb = fc.record({
    size: fc.integer({ min: 16, max: 24 }),
    nets: fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 24, maxLength: 24 }),
    expected: fc.integer({ min: 2, max: 10 }),
    tol: fc.constantFrom(0, 5000, 10_000),
    minParts: fc.integer({ min: 1, max: 8 }),
    idLen: fc.constantFrom(8, 64, MAX_PAYMENT_ID_LENGTH),
    sameTime: fc.boolean(),
  });

  it(
    `worst-case 16..24 payment pools finish within the time bound and return <= 256 candidates (${N_WORST} runs)`,
    () => {
      let maxMs = 0;
      let capped = 0;
      campaign('worstCase', 0xb10c_0002, N_WORST, worstArb, (r) => {
        const found: FoundPayment[] = Array.from({ length: r.size }, (_, i) => ({
          id: `${i.toString(16).padStart(2, '0')}`.padEnd(r.idLen, 'f'),
          token: '0xTok',
          net: BigInt(r.nets[i] as number),
          blockTime: r.sameTime ? 7 : i,
        }));
        const q: GroupQuery = { chainId: 31337, token: '0xtok', expectedNet: BigInt(r.expected), toleranceBps: r.tol, windowSec: 365 * 86_400, minParts: r.minParts };
        const t0 = performance.now();
        const m = matchSplitGroup(found, q);
        const ms = performance.now() - t0;
        maxMs = Math.max(maxMs, ms);
        expect(ms).toBeLessThan(5000);
        expect(m.candidates.length).toBeLessThanOrEqual(MAX_RETURNED_CANDIDATES);
        expect(m.truncated).toBe(r.size > MAX_GROUP_CANDIDATES);
        if (m.capped) capped += 1;
        expect(contractViolations({ found, q }, m)).toEqual([]);
      });
      report['worstCaseStats'] = { maxMs: Math.round(maxMs), cappedCases: capped };
      expect(capped).toBeGreaterThan(0);
    },
    LONG,
  );

  const poolArb = fc.record({
    n: fc.integer({ min: 1, max: 10 }),
    mask: fc.integer({ min: 0, max: 0xfffff }),
    victim: fc.integer({ min: 0, max: 9 }),
    at: fc.integer({ min: 0, max: 10 }),
    exact: fc.boolean(),
    otherToken: fc.boolean(),
    zeroNet: fc.boolean(),
  });

  it(
    `duplicate ids (exact and case variants, even for other tokens or zero net) are always INVALID_INPUT (${N_INVALID} runs)`,
    () => {
      let caseVariants = 0;
      campaign('duplicateIds', 0xb10c_0003, N_INVALID, poolArb, (r) => {
        const found: FoundPayment[] = Array.from({ length: r.n }, (_, i) => ({ id: caseify(`0xab${i}cd`, r.mask), token: '0xTok', net: 3n, blockTime: i }));
        const v = found[r.victim % r.n] as FoundPayment;
        const dupId = r.exact ? v.id : v.id === v.id.toUpperCase() ? v.id.toLowerCase() : v.id.toUpperCase();
        if (dupId !== v.id) caseVariants += 1;
        const dup: FoundPayment = { id: dupId, token: r.otherToken ? '0xOther' : '0xTok', net: r.zeroNet ? 0n : 3n, blockTime: 99 };
        const list = [...found];
        list.splice(Math.min(r.at, list.length), 0, dup);
        const q: GroupQuery = { chainId: 84532, token: '0xTok', expectedNet: 5n, toleranceBps: 0, windowSec: 1000 };
        expect(() => matchSplitGroup(list, q)).toThrow(AmountBlurError);
        try {
          matchSplitGroup(list, q);
        } catch (e) {
          expect((e as AmountBlurError).code).toBe('INVALID_INPUT');
        }
        // The same list without the duplicate is accepted, so the refusal is caused by the duplicate alone.
        expect(() => matchSplitGroup(found, q)).not.toThrow();
        // Positive control for the checker: swapping the dup id for a fresh one makes the list valid.
        expect(() => matchSplitGroup([...found, { ...dup, id: 'fresh-id' }], q)).not.toThrow();
      });
      report['duplicateIdCaseVariants'] = caseVariants;
      expect(caseVariants).toBeGreaterThan(0);
    },
    LONG,
  );

  it(
    `ids and tokens: 1..256 chars accepted, empty or >256 chars INVALID_INPUT, all within the time bound (${N_INVALID} runs)`,
    () => {
      campaign(
        'idLengths',
        0xb10c_0004,
        N_INVALID,
        fc.record({ len: fc.oneof(fc.integer({ min: 0, max: 600 }), fc.constantFrom(0, 1, 255, 256, 257, 258, 100_000)), which: fc.constantFrom('id', 'token', 'queryToken') }),
        (r) => {
          const s = 'x'.repeat(r.len);
          const ok = r.len >= 1 && r.len <= MAX_PAYMENT_ID_LENGTH;
          const base: FoundPayment = { id: 'a', token: '0xTok', net: 3n, blockTime: 1 };
          const found: FoundPayment[] =
            r.which === 'id' ? [base, { ...base, id: s }] : r.which === 'token' ? [base, { ...base, id: 'b', token: s }] : [base, { ...base, id: 'b' }];
          const q: GroupQuery = { chainId: 84532, token: r.which === 'queryToken' ? s : '0xTok', expectedNet: 5n, toleranceBps: 0, windowSec: 10 };
          const t0 = performance.now();
          let code = 'ok';
          try {
            matchSplitGroup(found, q);
          } catch (e) {
            code = e instanceof AmountBlurError ? e.code : `raw:${String(e)}`;
          }
          expect(performance.now() - t0).toBeLessThan(2000);
          expect(code).toBe(ok ? 'ok' : 'INVALID_INPUT');
        },
      );
    },
    LONG,
  );

  it('sixteen 256-char ids (the longest accepted) stay within the bound', () => {
    const found: FoundPayment[] = Array.from({ length: 16 }, (_, i) => ({ id: `${i.toString(16)}`.padEnd(MAX_PAYMENT_ID_LENGTH, 'e'), token: '0xTok', net: 1n, blockTime: 1 }));
    const q: GroupQuery = { chainId: 84532, token: '0xTok', expectedNet: 3n, toleranceBps: 0, windowSec: 10 };
    const t0 = performance.now();
    const m = matchSplitGroup(found, q);
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(m.capped).toBe(true);
    expect(contractViolations({ found, q }, m)).toEqual([]);
  });
});

describe('matching: block time domain', () => {
  it('refuses negative or non-finite block times and accepts zero and fractional ones', () => {
    const q: GroupQuery = { chainId: 31337, token: '0xTok', expectedNet: 2n, toleranceBps: 0, windowSec: 10 };
    const pay = (blockTime: number): FoundPayment[] => [
      { id: 'a', token: '0xTok', net: 1n, blockTime },
      { id: 'b', token: '0xTok', net: 1n, blockTime: 1 },
    ];
    for (const t of [-1, -5e-324, -Infinity, Infinity, Number.NaN]) {
      expect(() => matchSplitGroup(pay(t), q)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    }
    for (const t of [0, -0, 0.5, 9.75]) expect(matchSplitGroup(pay(t), q).candidates).toEqual([['a', 'b']]);
  });
});
