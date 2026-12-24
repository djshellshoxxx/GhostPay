import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { UxPrivacyError } from './errors.js';
import {
  MAX_ALLOWLIST,
  MAX_GUARDIANS,
  MAX_LIMITS,
  MAX_TIMELOCK_SECONDS,
  MAX_WINDOW_SECONDS,
  MIN_TIMELOCK_SECONDS,
  NATIVE_TOKEN,
  UNLIMITED_LIMIT,
  describePolicy,
  formatDuration,
  formatUnits,
  toSchemePolicyInput,
  validateFriendlyPolicy,
  type FriendlyGuardian,
  type FriendlyPolicy,
  type FriendlySpendLimit,
} from './policy.js';
import { MAX_SCORE, PRIVACY_LIMITS, SMALL_CROWD, SMALL_CROWD_CAP, computePrivacyScore, type PrivacyFacts } from './score.js';

const BURN = '0x0000000000000000000000000000000000000000';
const ALT_DEST = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

const hexAddrArb = (allowZero = false): fc.Arbitrary<string> =>
  fc
    .uint8Array({ minLength: 20, maxLength: 20 })
    .map((bytes) => {
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `0x${hex}`;
    })
    .filter((addr) => allowZero || addr !== BURN)
    .chain((lower) =>
      fc.constantFrom(
        lower,
        `0x${lower.slice(2).toUpperCase()}`,
        `0x${lower
          .slice(2)
          .split('')
          .map((c, idx) => (idx % 2 === 0 ? c.toUpperCase() : c))
          .join('')}`,
      ),
    );

const symbolArb = fc.string({
  unit: fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789$.-'.split('')),
  minLength: 1,
  maxLength: 12,
});

const safeLabelArb = fc.string({
  unit: fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 _-.:'.split('')),
  minLength: 0,
  maxLength: 40,
});

const validPolicyArb: fc.Arbitrary<FriendlyPolicy> = fc
  .record({
    useNullProto: fc.boolean(),
    name: fc.option(safeLabelArb, { nil: undefined }),
    destination: hexAddrArb(false),
    timeLockSeconds: fc.bigInt({ min: MIN_TIMELOCK_SECONDS, max: MAX_TIMELOCK_SECONDS }),
    rawLimits: fc.array(
      fc.record({
        token: hexAddrArb(true),
        symbol: symbolArb,
        decimals: fc.integer({ min: 0, max: 36 }),
        isUnlimited: fc.boolean(),
        limit: fc.bigInt({ min: 1n, max: UNLIMITED_LIMIT - 1n }),
        windowSeconds: fc.bigInt({ min: 1n, max: MAX_WINDOW_SECONDS }),
      }),
      { minLength: 0, maxLength: 6 },
    ),
    extraAllow: fc.option(fc.array(hexAddrArb(false), { minLength: 0, maxLength: 4 }), { nil: undefined }),
    rawGuardians: fc.option(
      fc.array(
        fc.record({
          address: hexAddrArb(false),
          label: fc.option(safeLabelArb, { nil: undefined }),
        }),
        { minLength: 0, maxLength: 5 },
      ),
      { nil: undefined },
    ),
  })
  .chain(({ useNullProto, name, destination, timeLockSeconds, rawLimits, extraAllow, rawGuardians }) => {
    const seenTok = new Set<string>();
    const spendLimits: FriendlySpendLimit[] = [];
    for (const r of rawLimits) {
      const k = r.token.toLowerCase();
      if (seenTok.has(k)) continue;
      seenTok.add(k);
      spendLimits.push({
        token: r.token,
        symbol: r.symbol,
        decimals: r.decimals,
        limit: r.isUnlimited ? 'unlimited' : r.limit,
        windowSeconds: r.isUnlimited ? 0n : r.windowSeconds,
      });
    }

    let allowlist: string[] | undefined;
    if (extraAllow !== undefined) {
      if (extraAllow.length === 0) {
        allowlist = [];
      } else {
        const seenAllow = new Set<string>([destination.toLowerCase()]);
        allowlist = [destination];
        for (const a of extraAllow) {
          const k = a.toLowerCase();
          if (seenAllow.has(k)) continue;
          seenAllow.add(k);
          allowlist.push(a);
        }
      }
    }

    let guardians: FriendlyGuardian[] | undefined;
    if (rawGuardians !== undefined) {
      const seenG = new Set<string>();
      guardians = [];
      for (const g of rawGuardians) {
        const k = g.address.toLowerCase();
        if (seenG.has(k)) continue;
        seenG.add(k);
        guardians.push(g.label === undefined ? { address: g.address } : { address: g.address, label: g.label });
      }
    }

    const thArb =
      guardians !== undefined && guardians.length > 0
        ? fc.integer({ min: 1, max: guardians.length })
        : fc.constant(undefined);

    return thArb.map((guardianThreshold) => {
      const base: Record<string, unknown> = useNullProto ? (Object.create(null) as Record<string, unknown>) : {};
      if (name !== undefined) base['name'] = name;
      base['destination'] = destination;
      base['timeLockSeconds'] = timeLockSeconds;
      base['spendLimits'] = spendLimits.map((row) =>
        useNullProto ? Object.assign(Object.create(null) as Record<string, unknown>, row) : row,
      );
      if (allowlist !== undefined) base['allowlist'] = allowlist;
      if (guardians !== undefined) {
        base['guardians'] = guardians.map((g) =>
          useNullProto ? Object.assign(Object.create(null) as Record<string, unknown>, g) : g,
        );
      }
      if (guardianThreshold !== undefined) base['guardianThreshold'] = guardianThreshold;
      return base as unknown as FriendlyPolicy;
    });
  });

function wrapPolicyWithToctouGetters(p: FriendlyPolicy): {
  proxyPolicy: FriendlyPolicy;
  counts: { top: Record<string, number>; limits: number; guardians: number };
} {
  const counts = {
    top: {
      name: 0,
      destination: 0,
      timeLockSeconds: 0,
      spendLimits: 0,
      allowlist: 0,
      guardians: 0,
      guardianThreshold: 0,
    },
    limits: 0,
    guardians: 0,
  };

  const wrappedLimits = p.spendLimits.map((row) => {
    const out: Record<string, unknown> = {};
    for (const key of ['token', 'symbol', 'decimals', 'limit', 'windowSeconds'] as const) {
      let reads = 0;
      const val = row[key];
      Object.defineProperty(out, key, {
        enumerable: true,
        get() {
          reads += 1;
          counts.limits += 1;
          if (reads === 1) return val;
          if (key === 'token') return ALT_DEST;
          if (key === 'symbol') return '<bad>';
          if (key === 'decimals') return 99;
          if (key === 'limit') return 'unlimited';
          return 0n;
        },
      });
    }
    return out as unknown as FriendlySpendLimit;
  });

  const wrappedGuardians = p.guardians?.map((g) => {
    const out: Record<string, unknown> = {};
    let addrReads = 0;
    let lblReads = 0;
    Object.defineProperty(out, 'address', {
      enumerable: true,
      get() {
        addrReads += 1;
        counts.guardians += 1;
        return addrReads === 1 ? g.address : BURN;
      },
    });
    Object.defineProperty(out, 'label', {
      enumerable: true,
      get() {
        lblReads += 1;
        counts.guardians += 1;
        return lblReads === 1 ? g.label : '\u0000';
      },
    });
    return out as unknown as FriendlyGuardian;
  });

  const out: Record<string, unknown> = {};
  Object.defineProperty(out, 'name', {
    enumerable: true,
    get() {
      counts.top['name'] = (counts.top['name'] ?? 0) + 1;
      return counts.top['name'] === 1 ? p.name : '\u202eEvil';
    },
  });
  Object.defineProperty(out, 'destination', {
    enumerable: true,
    get() {
      counts.top['destination'] = (counts.top['destination'] ?? 0) + 1;
      return counts.top['destination'] === 1 ? p.destination : BURN;
    },
  });
  Object.defineProperty(out, 'timeLockSeconds', {
    enumerable: true,
    get() {
      counts.top['timeLockSeconds'] = (counts.top['timeLockSeconds'] ?? 0) + 1;
      return counts.top['timeLockSeconds'] === 1 ? p.timeLockSeconds : 0n;
    },
  });
  Object.defineProperty(out, 'spendLimits', {
    enumerable: true,
    get() {
      counts.top['spendLimits'] = (counts.top['spendLimits'] ?? 0) + 1;
      return counts.top['spendLimits'] === 1 ? wrappedLimits : [];
    },
  });
  Object.defineProperty(out, 'allowlist', {
    enumerable: true,
    get() {
      counts.top['allowlist'] = (counts.top['allowlist'] ?? 0) + 1;
      return counts.top['allowlist'] === 1 ? p.allowlist : [ALT_DEST];
    },
  });
  Object.defineProperty(out, 'guardians', {
    enumerable: true,
    get() {
      counts.top['guardians'] = (counts.top['guardians'] ?? 0) + 1;
      return counts.top['guardians'] === 1 ? wrappedGuardians : [];
    },
  });
  Object.defineProperty(out, 'guardianThreshold', {
    enumerable: true,
    get() {
      counts.top['guardianThreshold'] = (counts.top['guardianThreshold'] ?? 0) + 1;
      return counts.top['guardianThreshold'] === 1 ? p.guardianThreshold : 99;
    },
  });

  return { proxyPolicy: out as unknown as FriendlyPolicy, counts };
}

describe('ux-privacy deterministic seeded fuzz suite (12,000 runs)', () => {
  it('fuzz (2,500 runs): valid FriendlyPolicy invariants & TOCTOU single-read parity', () => {
    let executed = 0;
    fc.assert(
      fc.property(validPolicyArb, (p) => {
        executed += 1;
        const val = validateFriendlyPolicy(p);
        expect(val.ok).toBe(true);
        const desc = describePolicy(p);
        const scheme = toSchemePolicyInput(p);

        expect(scheme.destination).toBe(p.destination.toLowerCase());
        expect(scheme.delaySeconds).toBe(p.timeLockSeconds);
        expect(scheme.limits).toHaveLength(p.spendLimits.length);
        for (let i = 0; i < p.spendLimits.length; i += 1) {
          const src = p.spendLimits[i]!;
          const out = scheme.limits[i]!;
          expect(out.token).toBe(src.token.toLowerCase());
          if (src.limit === 'unlimited') {
            expect(out.limit).toBe(UNLIMITED_LIMIT);
            expect(out.windowSeconds).toBe(0n);
          } else {
            expect(out.limit).toBe(src.limit);
            expect(out.windowSeconds).toBe(src.windowSeconds);
          }
        }

        if (p.allowlist !== undefined && p.allowlist.length > 0) {
          const line = desc.lines.find((l) => l.feature === 'allowlist');
          expect(line?.enforcement).toBe('notEnforced');
        }
        if (p.guardians !== undefined && p.guardians.length > 0) {
          const line = desc.lines.find((l) => l.feature === 'guardians');
          expect(line?.enforcement).toBe('notEnforced');
        }

        const { proxyPolicy, counts } = wrapPolicyWithToctouGetters(p);
        expect(validateFriendlyPolicy(proxyPolicy)).toEqual(val);
        for (const n of Object.values(counts.top)) expect(n).toBe(1);
        expect(counts.limits).toBe(p.spendLimits.length * 5);
        expect(counts.guardians).toBe((p.guardians?.length ?? 0) * 2);

        const { proxyPolicy: proxyPolicy2, counts: counts2 } = wrapPolicyWithToctouGetters(p);
        expect(describePolicy(proxyPolicy2)).toEqual(desc);
        for (const n of Object.values(counts2.top)) expect(n).toBe(1);

        const { proxyPolicy: proxyPolicy3, counts: counts3 } = wrapPolicyWithToctouGetters(p);
        expect(toSchemePolicyInput(proxyPolicy3)).toEqual(scheme);
        for (const n of Object.values(counts3.top)) expect(n).toBe(1);
      }),
      { seed: 0x55580101, numRuns: 2_500 },
    );
    expect(executed).toBe(2_500);
  });

  it('fuzz (2,500 runs): hostile/malformed FriendlyPolicy inputs never crash validate and fail closed in describe/toScheme', () => {
    const REVOKED_POLICY = Symbol('revokedPolicy');
    const hostilePolicyArb: fc.Arbitrary<unknown> = fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.integer(),
      fc.boolean(),
      fc.string(),
      fc.bigInt(),
      fc.array(fc.anything(), { maxLength: 5 }),
      fc.constant(new Date()),
      fc.constant(new Map()),
      fc.constant(new Set()),
      fc.constant(new Uint8Array(4)),
      fc.integer({ min: 0, max: 5 }).map((kind) => {
        if (kind === 0) return REVOKED_POLICY;
        if (kind === 1) {
          return {
            destination: ALT_DEST,
            get timeLockSeconds() {
              throw new Error('boom');
            },
            spendLimits: [],
          };
        }
        if (kind === 2) {
          const rows = [{ token: NATIVE_TOKEN, symbol: 'ETH', decimals: 18, limit: 1n, windowSeconds: 1n }];
          rows.length = 2;
          return { destination: ALT_DEST, timeLockSeconds: 86400n, spendLimits: rows };
        }
        if (kind === 3) {
          return {
            destination: ALT_DEST,
            timeLockSeconds: 86400n,
            spendLimits: new Array(MAX_LIMITS + 1).fill({
              token: NATIVE_TOKEN,
              symbol: 'ETH',
              decimals: 18,
              limit: 1n,
              windowSeconds: 1n,
            }),
          };
        }
        if (kind === 4) {
          return {
            destination: ALT_DEST,
            timeLockSeconds: 86400n,
            spendLimits: [],
            allowlist: new Array(MAX_ALLOWLIST + 1).fill(ALT_DEST),
          };
        }
        return {
          destination: ALT_DEST,
          timeLockSeconds: 86400n,
          spendLimits: [],
          guardians: new Array(MAX_GUARDIANS + 1).fill({ address: ALT_DEST }),
          guardianThreshold: 1,
        };
      }),
      fc.record({
        name: fc.oneof(fc.constant(undefined), fc.string({ maxLength: 60 }), fc.integer()),
        destination: fc.oneof(fc.constant(BURN), hexAddrArb(true), fc.string({ maxLength: 50 }), fc.integer()),
        timeLockSeconds: fc.oneof(
          fc.bigInt({ min: -10n, max: MAX_TIMELOCK_SECONDS + 100n }),
          fc.integer(),
          fc.constant(null),
        ),
        spendLimits: fc.oneof(
          fc.constant([]),
          fc.constant('bad'),
          fc.array(
            fc.oneof(
              fc.constant(null),
              fc.constant(undefined),
              fc.record({
                token: fc.oneof(hexAddrArb(true), fc.string({ maxLength: 20 }), fc.constant(null)),
                symbol: fc.oneof(symbolArb, fc.string({ maxLength: 20 }), fc.integer()),
                decimals: fc.oneof(fc.integer({ min: -5, max: 45 }), fc.double({ noNaN: false }), fc.string()),
                limit: fc.oneof(
                  fc.constant('unlimited'),
                  fc.bigInt({ min: -1n, max: UNLIMITED_LIMIT + 1n }),
                  fc.integer(),
                ),
                windowSeconds: fc.oneof(fc.bigInt({ min: -1n, max: MAX_WINDOW_SECONDS + 10n }), fc.integer()),
              }),
            ),
            { maxLength: 5 },
          ),
        ),
        allowlist: fc.oneof(fc.constant(undefined), fc.constant('bad'), fc.array(fc.anything(), { maxLength: 4 })),
        guardians: fc.oneof(fc.constant(undefined), fc.constant('bad'), fc.array(fc.anything(), { maxLength: 4 })),
        guardianThreshold: fc.oneof(fc.constant(undefined), fc.integer({ min: -2, max: 12 }), fc.string()),
      }),
    );

    let executed = 0;
    fc.assert(
      fc.property(hostilePolicyArb, (rawCandidate) => {
        executed += 1;
        let candidate = rawCandidate;
        if (rawCandidate === REVOKED_POLICY) {
          const rev = Proxy.revocable({ destination: ALT_DEST, timeLockSeconds: 86400n, spendLimits: [] }, {});
          rev.revoke();
          candidate = rev.proxy;
        }
        const val = validateFriendlyPolicy(candidate as FriendlyPolicy);
        expect(val.ok).toBe(!val.issues.some((i) => i.severity === 'error'));
        for (const issue of val.issues) {
          expect(issue.key).toBe(`policy.issue.${issue.code}`);
        }
        if (!val.ok) {
          expect(() => describePolicy(candidate as FriendlyPolicy)).toThrow(UxPrivacyError);
          expect(() => toSchemePolicyInput(candidate as FriendlyPolicy)).toThrow(UxPrivacyError);
        } else {
          const desc = describePolicy(candidate as FriendlyPolicy);
          const scheme = toSchemePolicyInput(candidate as FriendlyPolicy);
          expect(desc.lines.length).toBeGreaterThanOrEqual(4);
          expect(scheme.destination).toMatch(/^0x[0-9a-f]{40}$/);
        }
      }),
      { seed: 0x55580102, numRuns: 2_500 },
    );
    expect(executed).toBe(2_500);
  });

  it('fuzz (2,500 runs): computePrivacyScore valid-domain invariants & getter-TOCTOU parity', () => {
    const validFactsArb = fc.record({
      useNullProto: fc.boolean(),
      addressReuseCount: fc.integer({ min: 0, max: 1_000_000_000 }),
      amountMatchCount: fc.integer({ min: 0, max: 1_000_000_000 }),
      inOutAmountEqual: fc.boolean(),
      secondsBetweenInAndOut: fc.option(fc.integer({ min: 0, max: 10 * 365 * 24 * 3600 }), { nil: null }),
      gasFunding: fc.constantFrom<'unlinked' | 'linked' | 'unknown'>('unlinked', 'linked', 'unknown'),
      relayerUsed: fc.boolean(),
      anonymitySetSize: fc.option(fc.integer({ min: 0, max: 1_000_000_000 }), { nil: null }),
    });

    let executed = 0;
    fc.assert(
      fc.property(validFactsArb, ({ useNullProto, ...facts }) => {
        executed += 1;
        const input = (
          useNullProto ? Object.assign(Object.create(null) as Record<string, unknown>, facts) : facts
        ) as PrivacyFacts;
        const report = computePrivacyScore(input);
        expect(report.score).toBeGreaterThanOrEqual(0);
        expect(report.score).toBeLessThanOrEqual(MAX_SCORE);
        expect(report.rawScore).toBeGreaterThanOrEqual(0);
        expect(report.rawScore).toBeLessThanOrEqual(100);
        expect(report.factors.reduce((sum, f) => sum + f.weight, 0)).toBe(100);
        expect(report.limits).toBe(PRIVACY_LIMITS);
        if (facts.anonymitySetSize !== null && facts.anonymitySetSize < SMALL_CROWD) {
          expect(report.score).toBeLessThanOrEqual(SMALL_CROWD_CAP);
          expect(report.caps.map((c) => c.id)).toContain('smallCrowd');
        }

        const counts: Record<keyof PrivacyFacts, number> = {
          addressReuseCount: 0,
          amountMatchCount: 0,
          inOutAmountEqual: 0,
          secondsBetweenInAndOut: 0,
          gasFunding: 0,
          relayerUsed: 0,
          anonymitySetSize: 0,
        };
        const toctouFacts: Record<string, unknown> = {};
        for (const key of Object.keys(counts) as (keyof PrivacyFacts)[]) {
          Object.defineProperty(toctouFacts, key, {
            enumerable: true,
            get() {
              counts[key] += 1;
              return counts[key] === 1 ? facts[key] : 'CORRUPTED';
            },
          });
        }
        expect(computePrivacyScore(toctouFacts as unknown as PrivacyFacts)).toEqual(report);
        for (const c of Object.values(counts)) expect(c).toBe(1);
      }),
      { seed: 0x55580103, numRuns: 2_500 },
    );
    expect(executed).toBe(2_500);
  });

  it('fuzz (2,500 runs): hostile/malformed PrivacyFacts always fail closed with UxPrivacyError', () => {
    const validBase: PrivacyFacts = {
      addressReuseCount: 0,
      amountMatchCount: 10,
      inOutAmountEqual: false,
      secondsBetweenInAndOut: 3600,
      gasFunding: 'unlinked',
      relayerUsed: true,
      anonymitySetSize: 50,
    };

    const REVOKED_FACTS = Symbol('revokedFacts');
    const hostileFactsArb: fc.Arbitrary<unknown> = fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.integer(),
      fc.string(),
      fc.boolean(),
      fc.array(fc.anything(), { maxLength: 4 }),
      fc.constant(new Date()),
      fc.constant(new Map()),
      fc.constant(Object.assign([], validBase)),
      fc.constant(Object.assign(new Date(), validBase)),
      fc.constant(REVOKED_FACTS),
      fc.constantFrom<keyof PrivacyFacts>(
        'addressReuseCount',
        'amountMatchCount',
        'inOutAmountEqual',
        'secondsBetweenInAndOut',
        'gasFunding',
        'relayerUsed',
        'anonymitySetSize',
      ).chain((badKey) =>
        fc
          .oneof(
            fc.constant(undefined),
            fc.constant(-1),
            fc.constant(Number.NaN),
            fc.constant(Infinity),
            fc.constant(1.5),
            fc.constant(10 ** 10),
            fc.constant('bad'),
            fc.constant({}),
          )
          .filter((v) => {
            if (badKey === 'secondsBetweenInAndOut' || badKey === 'anonymitySetSize') return v !== null;
            return true;
          })
          .map((badVal) => ({ ...validBase, [badKey]: badVal })),
      ),
    );

    let executed = 0;
    fc.assert(
      fc.property(hostileFactsArb, (rawCandidate) => {
        executed += 1;
        let candidate = rawCandidate;
        if (rawCandidate === REVOKED_FACTS) {
          const rev = Proxy.revocable({ ...validBase }, {});
          rev.revoke();
          candidate = rev.proxy;
        }
        try {
          computePrivacyScore(candidate as PrivacyFacts);
          expect.unreachable('Expected computePrivacyScore to throw');
        } catch (err) {
          expect(err).toBeInstanceOf(UxPrivacyError);
          expect((err as UxPrivacyError).code).toBe('INVALID_INPUT');
        }
      }),
      { seed: 0x55580104, numRuns: 2_500 },
    );
    expect(executed).toBe(2_500);
  });

  it('fuzz (2,000 runs): formatDuration and formatUnits valid invariants and hostile rejection', () => {
    const validRuns = 1_000;
    const hostileRuns = 1_000;
    let validCount = 0;
    let hostileCount = 0;

    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 2n ** 64n }),
        fc.bigInt({ min: 0n, max: 2n ** 256n - 1n }),
        fc.integer({ min: 0, max: 36 }),
        (secs, amt, dec) => {
          validCount += 1;
          const dur = formatDuration(secs);
          expect(dur.length).toBeGreaterThan(0);
          if (secs === 0n) expect(dur).toBe('0 seconds');

          const units = formatUnits(amt, dec);
          const [whole = '', frac = ''] = units.split('.');
          expect(BigInt(whole + frac.padEnd(dec, '0'))).toBe(amt);
        },
      ),
      { seed: 0x55580105, numRuns: validRuns },
    );

    const badBigIntArb = fc.oneof(
      fc.bigInt({ min: -(2n ** 64n), max: -1n }),
      fc.constant(null),
      fc.constant(undefined),
      fc.integer(),
      fc.boolean(),
      fc.string(),
      fc.array(fc.integer()),
      fc.constant({ valueOf: () => 1n }),
    );
    const badDecimalsArb = fc.oneof(
      fc.integer({ min: -100, max: -1 }),
      fc.integer({ min: 37, max: 200 }),
      fc.constant(1.5),
      fc.constant(Number.NaN),
      fc.constant(Infinity),
      fc.constant('6'),
      fc.constant(null),
    );

    fc.assert(
      fc.property(badBigIntArb, badDecimalsArb, (badBig, badDec) => {
        hostileCount += 1;
        expect(() => formatDuration(badBig as unknown as bigint)).toThrow(UxPrivacyError);
        expect(() => formatUnits(badBig as unknown as bigint, 6)).toThrow(UxPrivacyError);
        expect(() => formatUnits(1n, badDec as unknown as number)).toThrow(UxPrivacyError);
      }),
      { seed: 0x55580106, numRuns: hostileRuns },
    );

    expect(validCount + hostileCount).toBe(2_000);
  });
});
