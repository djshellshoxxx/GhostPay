import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  GuardedBreaker,
  GuardError,
  LossBudget,
  MemoryAttemptLimiter,
  MemoryReplayStore,
  TokenBucketLimiter,
  TrustedProxies,
  bucketKey,
  cidrContains,
  createChallengeService,
  groupKey,
  groupOfBucketKey,
  parseCidr,
  parseIp,
  resolveClientIp,
  type ChallengeDifficulty,
  type LossReservation,
  type Outcome,
  type ParsedIp,
  type VerifyInput,
} from './index.js';
import { ConfigError, loadOptionalSecret, loadSecret, type Env, type SecretSource } from './secrets.js';

const as = <T>(v: unknown): T => v as T;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function solveQuestion(q: string): string {
  let m: RegExpMatchArray | null;
  if ((m = /^What is (\d+) ([+\-*]) (\d+)\?$/u.exec(q))) {
    const a = Number(m[1]);
    const b = Number(m[3]);
    return String(m[2] === '+' ? a + b : m[2] === '-' ? a - b : a * b);
  }
  if ((m = /^What is (\d+) \* (\d+) \+ (\d+)\?$/u.exec(q))) {
    return String(Number(m[1]) * Number(m[2]) + Number(m[3]));
  }
  if ((m = /^Counting from 1, which letter is number (\d+) of the word "(\w+)"\?$/u.exec(q))) {
    return (m[2] as string)[Number(m[1]) - 1] as string;
  }
  if ((m = /^What number comes next: (\d+), (\d+), (\d+), (\d+), \?$/u.exec(q))) {
    const t = m.slice(1, 5).map(Number) as [number, number, number, number];
    return t[1] - t[0] === t[2] - t[1] ? String(t[3] + (t[1] - t[0])) : String(t[3] * 2);
  }
  if ((m = /^How many times does the letter "(\w)" appear in the word "(\w+)"\?$/u.exec(q))) {
    return String([...(m[2] as string)].filter((c) => c === m?.[1]).length);
  }
  if ((m = /^Type the word "(\w+)" backwards\.$/u.exec(q))) {
    return [...(m[1] as string)].reverse().join('');
  }
  if ((m = /^Which of these words is the (longest|shortest): (\w+), (\w+), (\w+)\?$/u.exec(q))) {
    const ws = m.slice(2, 5);
    return [...ws].sort((a, b) => (m?.[1] === 'longest' ? b.length - a.length : a.length - b.length))[0] as string;
  }
  if ((m = /^Which of these words comes (first|last) in alphabetical order: (\w+), (\w+), (\w+)\?$/u.exec(q))) {
    const s = m.slice(2, 5).sort();
    return (m[1] === 'first' ? s[0] : s[2]) as string;
  }
  throw new Error(`unrecognised question: ${q}`);
}

const arbParsedIp: fc.Arbitrary<ParsedIp> = fc.oneof(
  fc.uint8Array({ minLength: 4, maxLength: 4 }).map((bytes): ParsedIp => ({ family: 4, bytes })),
  fc.uint8Array({ minLength: 16, maxLength: 16 }).map((bytes): ParsedIp => ({ family: 6, bytes })),
);

const arbIpv4String = fc
  .tuple(
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  )
  .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

const arbIpv6String = fc
  .array(fc.integer({ min: 0, max: 0xffff }), { minLength: 8, maxLength: 8 })
  .map((g) => g.map((n) => n.toString(16)).join(':'));

const arbIpv4MappedString = fc.oneof(
  fc
    .tuple(fc.constantFrom('::ffff:', '::FFFF:', '0:0:0:0:0:ffff:'), arbIpv4String)
    .map(([prefix, v4]) => `${prefix}${v4}`),
  fc
    .tuple(
      fc.constantFrom('::ffff:', '::FFFF:'),
      fc.integer({ min: 0, max: 0xffff }),
      fc.integer({ min: 0, max: 0xffff }),
    )
    .map(([prefix, hi, lo]) => `${prefix}${hi.toString(16)}:${lo.toString(16)}`),
);

const arbIpv6CompressedString = fc
  .integer({ min: 0, max: 6 })
  .chain((headLen) =>
    fc.tuple(
      fc.array(fc.integer({ min: 1, max: 0xffff }), { minLength: headLen, maxLength: headLen }),
      fc.array(fc.integer({ min: 1, max: 0xffff }), { minLength: 0, maxLength: 6 - headLen }),
    ),
  )
  .map(([head, tail]) => `${head.map((n) => n.toString(16)).join(':')}::${tail.map((n) => n.toString(16)).join(':')}`);

const arbIpString = fc.oneof(arbIpv4String, arbIpv6String, arbIpv4MappedString, arbIpv6CompressedString);

describe('relayer-guard deterministic fuzzing (13,500 runs)', () => {
  it('fuzzes parseIp across arbitrary strings, valid literals, and non-strings (2,000 runs)', () => {
    const arbitraryInput = fc.oneof(
      arbIpString,
      fc.string({ unit: 'binary', maxLength: 128 }),
      fc.constantFrom(null, undefined, 0, {}, [], true),
    );
    fc.assert(
      fc.property(arbitraryInput, (raw) => {
        const res = parseIp(as<string>(raw));
        if (res === null) return true;
        if (res.family === 4) return res.bytes instanceof Uint8Array && res.bytes.length === 4;
        return res.family === 6 && res.bytes instanceof Uint8Array && res.bytes.length === 16;
      }),
      { seed: 2026122101, numRuns: 2000 },
    );
  });

  it('fuzzes parseCidr and cidrContains across arbitrary strings and valid CIDRs (2,000 runs)', () => {
    const arbCidrCandidate = fc.oneof(
      fc
        .tuple(arbIpv4String, fc.integer({ min: -2, max: 36 }))
        .map(([ip, pfx]) => `${ip}/${pfx}`),
      fc
        .tuple(arbIpv6String, fc.integer({ min: -2, max: 132 }))
        .map(([ip, pfx]) => `${ip}/${pfx}`),
      fc
        .tuple(arbIpv4MappedString, fc.integer({ min: -2, max: 36 }))
        .map(([ip, pfx]) => `${ip}/${pfx}`),
      fc
        .tuple(arbIpv6CompressedString, fc.integer({ min: -2, max: 132 }))
        .map(([ip, pfx]) => `${ip}/${pfx}`),
      fc.string({ unit: 'binary', maxLength: 128 }),
      fc.constantFrom(null, undefined, 42, {}, []),
    );
    fc.assert(
      fc.property(arbCidrCandidate, arbParsedIp, (rawCidr, ip) => {
        let block;
        try {
          block = parseCidr(as<string>(rawCidr));
        } catch (err) {
          expect(err).toBeInstanceOf(GuardError);
          expect((err as GuardError).code).toBe('INVALID_ADDRESS');
          return true;
        }
        const contained = cidrContains(block, ip);
        expect(typeof contained).toBe('boolean');
        if (block.family !== ip.family) expect(contained).toBe(false);
        return true;
      }),
      { seed: 2026122102, numRuns: 2000 },
    );
  });

  it('fuzzes bucketKey, groupKey, and groupOfBucketKey invariants (1,500 runs)', () => {
    fc.assert(
      fc.property(
        arbParsedIp,
        fc.integer({ min: -2, max: 35 }),
        fc.integer({ min: -2, max: 132 }),
        fc.string({ maxLength: 100 }),
        (ip, v4, v6, opaque) => {
          const valid = v4 >= 1 && v4 <= 32 && v6 >= 1 && v6 <= 128;
          if (!valid) {
            expect(() => bucketKey(ip, { v4, v6 })).toThrow(GuardError);
          } else {
            const key = bucketKey(ip, { v4, v6 });
            expect(key.startsWith(`${ip.family}:`)).toBe(true);
            const g = groupOfBucketKey(key);
            if ((ip.family === 4 && v4 >= 24) || (ip.family === 6 && v6 >= 48)) {
              expect(g).toBe(groupKey(ip));
            } else {
              expect(g.startsWith(`${ip.family}:`)).toBe(true);
            }
            expect(groupOfBucketKey(g)).toBe(g);
          }
          expect(typeof groupOfBucketKey(opaque)).toBe('string');
        },
      ),
      { seed: 2026122103, numRuns: 1500 },
    );
  });

  it('fuzzes resolveClientIp across trusted proxies, direct peers, and hostile forwardedFor inputs (2,000 runs)', () => {
    const arbTrustedList = fc.array(
      fc.tuple(arbIpString, fc.integer({ min: 0, max: 128 })).map(([ip, rawPfx]) => {
        const parsed = parseIp(ip);
        const maxPfx = parsed?.family === 4 ? 32 : 128;
        return `${ip}/${rawPfx % (maxPfx + 1)}`;
      }),
      { maxLength: 6 },
    );
    const arbFffItem = fc.oneof(
      arbIpString,
      arbIpString.map((ip) => `  ${ip} \t`),
      fc.constant(''),
      fc.constant('   '),
      fc.string({ maxLength: 40 }),
    );
    const arbFff = fc.oneof(
      fc.constant(undefined),
      fc.constant(null),
      fc.integer(),
      fc.string({ maxLength: 200 }),
      fc.array(fc.oneof(arbFffItem, fc.constant(null), fc.integer()), { maxLength: 20 }),
      fc.array(arbFffItem, { minLength: 1, maxLength: 20 }).map((xs) => xs.join(',')),
      fc.array(arbFffItem, { minLength: 1, maxLength: 20 }).map((xs) => xs.join(', ')),
    );
    fc.assert(
      fc.property(
        arbTrustedList,
        fc.oneof(arbIpString, fc.string({ maxLength: 40 }), fc.constant(undefined), fc.constant(null)),
        arbFff,
        fc.integer({ min: 1, max: 32 }),
        (cidrs, peer, forwardedFor, maxEntries) => {
          const trusted = new TrustedProxies(cidrs);
          const resolved = resolveClientIp({
            peer: as<string | undefined>(peer),
            forwardedFor: as<string | readonly string[] | undefined>(forwardedFor),
            trusted,
            maxEntries,
          });
          const parsedPeer = typeof peer === 'string' ? parseIp(peer) : null;
          if (parsedPeer !== null && !trusted.has(parsedPeer)) {
            expect(resolved).not.toBeNull();
            expect(resolved?.source).toBe('socket');
            expect(resolved?.ip).toEqual(parsedPeer);
          }
          if (resolved === null) return true;
          expect(resolved.ip.family === 4 || resolved.ip.family === 6).toBe(true);
          expect(resolved.ip.bytes.length).toBe(resolved.ip.family === 4 ? 4 : 16);
          if (resolved.source === 'forwarded') {
            expect(parsedPeer !== null && trusted.has(parsedPeer)).toBe(true);
          }
          return true;
        },
      ),
      { seed: 2026122104, numRuns: 2000 },
    );
  });

  it('fuzzes loadSecret and loadOptionalSecret without raw TypeErrors or secret leakage (1,500 runs)', () => {
    const arbHex = fc.uint8Array({ minLength: 1, maxLength: 64 }).map((b) => Buffer.from(b).toString('hex'));
    const arbVal = fc.oneof(arbHex, fc.string({ maxLength: 120 }), fc.constant(undefined), fc.constant(null), fc.integer());
    fc.assert(
      fc.property(
        arbVal,
        fc.integer({ min: -2, max: 80 }),
        fc.integer({ min: -2, max: 80 }),
        fc.boolean(),
        (val, minBytes, maxBytes, prod) => {
          const src: SecretSource = {
            fileVar: 'FUZZ_KEY_FILE',
            valueVar: 'FUZZ_KEY',
            minBytes,
            maxBytes,
          };
          const env: Env = as<Env>({
            FUZZ_KEY: val,
            NODE_ENV: prod ? 'production' : 'test',
          });
          const validBounds =
            Number.isInteger(minBytes) &&
            Number.isInteger(maxBytes) &&
            minBytes >= 0 &&
            maxBytes >= minBytes &&
            maxBytes <= 4096;
          try {
            const out = loadOptionalSecret(env, src);
            expect(validBounds).toBe(true);
            if (out !== undefined) {
              expect(out.length).toBeGreaterThanOrEqual(minBytes);
              expect(out.length).toBeLessThanOrEqual(maxBytes);
            }
          } catch (err) {
            expect(err).toBeInstanceOf(ConfigError);
            if (typeof val === 'string' && val.length >= 8) {
              expect((err as Error).message).not.toContain(val);
            }
          }
          try {
            const out = loadSecret(env, src);
            expect(validBounds).toBe(true);
            expect(out.length).toBeGreaterThanOrEqual(minBytes);
            expect(out.length).toBeLessThanOrEqual(maxBytes);
          } catch (err) {
            expect(err).toBeInstanceOf(ConfigError);
            if (typeof val === 'string' && val.length >= 8) {
              expect((err as Error).message).not.toContain(val);
            }
          }
          return true;
        },
      ),
      { seed: 2026122105, numRuns: 1500 },
    );
  });

  it('fuzzes GuardedBreaker state machine invariants across random schedules (1,500 runs)', () => {
    const arbOutcome = fc.constantFrom<Outcome | 'drop' | 'trip' | 'reset'>(
      'success',
      'failure',
      'neutral',
      'drop',
      'trip',
      'reset',
    );
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 1, max: 100 }).map((n) => n / 100),
        fc.array(fc.tuple(arbOutcome, fc.integer({ min: 0, max: 2500 }), fc.boolean()), { maxLength: 40 }),
        (minSamples, extraWindow, failureRatio, steps) => {
          const clock = { t: 1000 };
          const opts = {
            windowSize: minSamples + extraWindow - 1,
            minSamples,
            failureRatio,
            cooldownMs: 1000,
            probeTimeoutMs: 500,
            maxNeutralProbes: 3,
          };
          const b = new GuardedBreaker(opts, () => clock.t);
          for (const [op, dt, validated] of steps) {
            clock.t += dt;
            if (op === 'trip') b.trip();
            else if (op === 'reset') b.reset();
            else {
              const p = b.tryAcquire({ validated });
              if (p !== null && op !== 'drop') p.settle(op);
            }
            if (b.state !== 'closed') {
              expect(b.health()).not.toBe('ok');
            }
          }
          clock.t += 1000 + 500 + 1000 + 1;
          expect(b.tryAcquire({ validated: true })).not.toBeNull();
          return true;
        },
      ),
      { seed: 2026122106, numRuns: 1500 },
    );
  });

  it('fuzzes TokenBucketLimiter and LossBudget invariants with reference spent/cleanReserve checks (1,500 runs)', () => {
    interface RefSpend {
      window: number;
      spent: bigint;
      lost: bigint;
    }
    interface PendingRes {
      readonly res: LossReservation;
      readonly key: string;
      readonly window: number;
      readonly estimate: bigint;
      readonly slot: RefSpend;
    }
    const PER_KEY_LIMIT = 50n;
    const GLOBAL_LIMIT = 80n;
    const CLEAN_RESERVE = 20n;
    const MAX_KEYS = 2;
    const WINDOW_MS = 1000;

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 1, max: 10 }),
        fc.array(
          fc.tuple(
            fc.constantFrom('a', 'b', 'c', 'd'),
            fc.integer({ min: 0, max: 1500 }),
            fc.integer({ min: 0, max: 6 }),
            fc.constantFrom<'settle_half' | 'settle_full' | 'release' | 'hold'>(
              'settle_half',
              'settle_full',
              'release',
              'hold',
            ),
          ),
          { maxLength: 40 },
        ),
        (burst, ratePerSecond, steps) => {
          const clock = { t: 0 };
          const limiter = new TokenBucketLimiter({ burst, ratePerSecond, maxKeys: MAX_KEYS }, () => clock.t);
          const budget = new LossBudget(
            {
              windowMs: WINDOW_MS,
              perKeyLimit: PER_KEY_LIMIT,
              globalLimit: GLOBAL_LIMIT,
              maxKeys: MAX_KEYS,
              cleanReserve: CLEAN_RESERVE,
            },
            () => clock.t,
          );

          const refKeys = new Map<string, RefSpend>();
          const refOverflow: RefSpend = { window: -1, spent: 0n, lost: 0n };
          const refGlobal: RefSpend = { window: -1, spent: 0n, lost: 0n };
          const pending: PendingRes[] = [];
          let lateInWindow = { window: -1, global: 0n, slots: new WeakMap<RefSpend, bigint>() };

          const refResolve = (
            key: string,
            create: boolean,
            w: number,
          ): { slot: RefSpend; overflow: boolean; undo: () => void } => {
            const existing = refKeys.get(key);
            if (existing !== undefined) {
              if (create) {
                refKeys.delete(key);
                refKeys.set(key, existing);
              }
              return { slot: existing, overflow: false, undo: () => undefined };
            }
            if (refKeys.size < MAX_KEYS) {
              const fresh: RefSpend = { window: w, spent: 0n, lost: 0n };
              if (create) refKeys.set(key, fresh);
              return { slot: fresh, overflow: false, undo: () => refKeys.delete(key) };
            }
            // MAX_KEYS is below the implementation's 8-entry scan, so the oldest stale entry anywhere is evictable (L-8).
            const staleEntry = [...refKeys.entries()].find(([, spend]) => spend.window !== w);
            if (staleEntry !== undefined) {
              const fresh: RefSpend = { window: w, spent: 0n, lost: 0n };
              if (create) {
                refKeys.delete(staleEntry[0]);
                refKeys.set(key, fresh);
              }
              return { slot: fresh, overflow: false, undo: () => refKeys.delete(key) };
            }
            return { slot: refOverflow, overflow: true, undo: () => undefined };
          };

          const refAdmits = (slot: RefSpend, amount: bigint, w: number): boolean => {
            const slotSpent = slot.window === w ? slot.spent : 0n;
            const slotLost = slot.window === w ? slot.lost : 0n;
            const globalSpent = refGlobal.window === w ? refGlobal.spent : 0n;
            const cap = slotLost === 0n ? GLOBAL_LIMIT : GLOBAL_LIMIT - CLEAN_RESERVE;
            return amount <= PER_KEY_LIMIT - slotSpent && amount <= cap - globalSpent;
          };

          const refAdd = (slot: RefSpend, delta: bigint, lost: bigint, w: number): void => {
            for (const entry of [slot, refGlobal]) {
              if (entry.window !== w) {
                entry.window = w;
                entry.spent = 0n;
                entry.lost = 0n;
              }
              entry.spent += delta;
              entry.lost += lost;
            }
          };

          const assertBudgetInvariants = (w: number): void => {
            // Conservation: sum of per-slot spent in window w === global spent in window w
            let sumSlots = 0n;
            if (refOverflow.window === w) {
              const lateOvf = lateInWindow.window === w ? (lateInWindow.slots.get(refOverflow) ?? 0n) : 0n;
              expect(refOverflow.spent).toBeGreaterThanOrEqual(0n);
              expect(refOverflow.spent).toBeLessThanOrEqual(PER_KEY_LIMIT + lateOvf);
              sumSlots += refOverflow.spent;
            }
            for (const s of refKeys.values()) {
              if (s.window === w) {
                const lateSlot = lateInWindow.window === w ? (lateInWindow.slots.get(s) ?? 0n) : 0n;
                expect(s.spent).toBeGreaterThanOrEqual(0n);
                expect(s.spent).toBeLessThanOrEqual(PER_KEY_LIMIT + lateSlot);
                sumSlots += s.spent;
              }
            }
            const globalSpent = refGlobal.window === w ? refGlobal.spent : 0n;
            const lateGlobal = lateInWindow.window === w ? lateInWindow.global : 0n;
            expect(globalSpent).toBeGreaterThanOrEqual(0n);
            expect(globalSpent).toBeLessThanOrEqual(GLOBAL_LIMIT + lateGlobal);
            expect(sumSlots).toBe(globalSpent);

            // Clean-reserve & per-key admission consistency via allows(k) across tracked + clean keys
            for (const probeKey of ['a', 'b', 'c', 'd', 'clean-probe']) {
              const probed = refResolve(probeKey, false, w);
              expect(budget.allows(probeKey)).toBe(refAdmits(probed.slot, 1n, w));
            }
          };

          const settlePending = (p: PendingRes, actual: bigint, w: number): void => {
            expect(p.res.settle(actual)).toBe(true);
            expect(p.res.settled).toBe(true);
            expect(p.res.settle(0n)).toBe(false);
            expect(p.res.release()).toBe(false);
            if (w === p.window) {
              refAdd(p.slot, actual - p.estimate, actual, w);
            } else {
              const late = refResolve(p.key, true, w);
              refAdd(late.slot, actual, actual, w);
              if (lateInWindow.window !== w) {
                lateInWindow = { window: w, global: 0n, slots: new WeakMap<RefSpend, bigint>() };
              }
              lateInWindow.global += actual;
              lateInWindow.slots.set(late.slot, (lateInWindow.slots.get(late.slot) ?? 0n) + actual);
            }
          };

          const releasePending = (p: PendingRes, w: number): void => {
            expect(p.res.release()).toBe(true);
            expect(p.res.settled).toBe(true);
            expect(p.res.release()).toBe(false);
            expect(p.res.settle(0n)).toBe(false);
            if (w === p.window) {
              refAdd(p.slot, -p.estimate, 0n, w);
            }
          };

          const admittedPerKey = new Map<string, number>();
          let totalElapsed = 0;

          for (const [key, dt, cost, action] of steps) {
            clock.t += dt;
            totalElapsed += dt;
            const w = Math.floor(clock.t / WINDOW_MS);

            const res = limiter.take(key, cost);
            if (res.ok) admittedPerKey.set(key, (admittedPerKey.get(key) ?? 0) + cost);

            // Drain one pending reservation when queue builds up or on half of steps
            if (pending.length > 0 && (pending.length >= 3 || cost % 2 === 1)) {
              const old = pending.shift() as PendingRes;
              if (action === 'release') releasePending(old, w);
              else settlePending(old, action === 'settle_half' ? old.estimate / 2n : old.estimate, w);
              assertBudgetInvariants(w);
            }

            const estimate = BigInt(cost * 10);
            const resolved = refResolve(key, true, w);
            const shouldAdmit = refAdmits(resolved.slot, estimate, w);
            const r = budget.reserve(key, estimate);

            if (!shouldAdmit) {
              resolved.undo();
              expect(r).toBeNull();
            } else {
              expect(r).not.toBeNull();
              const nonNullR = r as LossReservation;
              expect(nonNullR.window).toBe(w);
              expect(nonNullR.estimate).toBe(estimate);
              expect(nonNullR.overflow).toBe(resolved.overflow);
              expect(nonNullR.settled).toBe(false);
              refAdd(resolved.slot, estimate, 0n, w);

              const rec: PendingRes = { res: nonNullR, key, window: w, estimate, slot: resolved.slot };
              if (action === 'hold') {
                pending.push(rec);
              } else if (action === 'release') {
                releasePending(rec, w);
              } else {
                const actual = action === 'settle_half' ? estimate / 2n : estimate;
                settlePending(rec, actual, w);
              }
            }
            assertBudgetInvariants(w);
          }

          const finalW = Math.floor(clock.t / WINDOW_MS);
          while (pending.length > 0) {
            const old = pending.shift() as PendingRes;
            releasePending(old, finalW);
            assertBudgetInvariants(finalW);
          }

          for (const total of admittedPerKey.values()) {
            expect(total).toBeLessThanOrEqual(burst + (totalElapsed / 1000) * ratePerSecond + 1e-6);
          }
          return true;
        },
      ),
      { seed: 2026122107, numRuns: 1500 },
    );
  });

  it('fuzzes ChallengeService issue/verify, MemoryReplayStore, MemoryAttemptLimiter, partitions, and malformed/revoked inputs (1,500 runs)', async () => {
    const SECRET_1 = new Uint8Array(32).fill(0x11);
    const SECRET_2 = new Uint8Array(32).fill(0x22);
    const makeRand = (seed: number): ((n: number) => Uint8Array) => {
      let ctr = 0;
      return (n) => createHash('sha256').update(`${seed}:${ctr++}`).digest().subarray(0, n);
    };

    interface TrackedChallenge {
      readonly token: string;
      readonly answer: string;
      readonly context: string;
      readonly expiresAt: number;
      readonly partition: string | undefined;
      attempts: number;
      replayed: boolean;
    }

    const arbStep = fc.oneof(
      fc.record({
        kind: fc.constant('issue' as const),
        ctx: fc.constantFrom('1:0xaaa', '1:0xbbb', '10:0xccc'),
        partition: fc.constantFrom<string | undefined>(undefined, 'p1', 'p2'),
        dt: fc.integer({ min: 0, max: 3000 }),
      }),
      fc.record({
        kind: fc.constant('solve' as const),
        idx: fc.integer({ min: 0, max: 10 }),
        partition: fc.constantFrom<string | undefined>(undefined, 'p1', 'p2'),
        dt: fc.integer({ min: 0, max: 3000 }),
        wrapSpace: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant('wrong' as const),
        idx: fc.integer({ min: 0, max: 10 }),
        partition: fc.constantFrom<string | undefined>(undefined, 'p1', 'p2'),
        dt: fc.integer({ min: 0, max: 3000 }),
      }),
      fc.record({
        kind: fc.constant('wrong_ctx' as const),
        idx: fc.integer({ min: 0, max: 10 }),
        dt: fc.integer({ min: 0, max: 3000 }),
      }),
      fc.record({
        kind: fc.constant('malformed' as const),
        badInput: fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.string({ maxLength: 64 }),
          fc.record({
            token: fc.oneof(fc.string({ maxLength: 100 }), fc.constant(null), fc.integer()),
            answer: fc.oneof(fc.string({ maxLength: 80 }), fc.constant(null), fc.integer()),
            context: fc.oneof(fc.string({ maxLength: 300 }), fc.constant(null)),
            partition: fc.oneof(fc.constant(''), fc.constant('x'.repeat(257)), fc.constant(123), fc.constant(undefined)),
          }),
          fc.constant('REVOKED_PROXY' as const),
        ),
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.constantFrom<ChallengeDifficulty>(1, 2, 3),
        fc.integer({ min: 1000, max: 5000 }),
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 2, max: 6 }),
        fc.array(arbStep, { minLength: 1, maxLength: 20 }),
        async (seed, difficulty, ttlMs, maxAttempts, maxPerPartition, steps) => {
          const clock = { t: 1_000_000 };
          const maxEntries = maxPerPartition * 2;
          const replayStore = new MemoryReplayStore({ maxEntries, maxPerPartition, now: () => clock.t });
          const attemptLimiter = new MemoryAttemptLimiter({ maxEntries, maxPerPartition, now: () => clock.t });
          const svc = createChallengeService({
            secrets: [SECRET_1, SECRET_2],
            difficulty,
            ttlMs,
            maxAttempts,
            now: () => clock.t,
            randomBytes: makeRand(seed),
            replayStore,
            attemptLimiter,
          });
          const issued: TrackedChallenge[] = [];
          const liveReplays = new Map<string, number>();

          for (const step of steps) {
            if (step.kind === 'malformed') {
              const badInput =
                step.badInput === 'REVOKED_PROXY'
                  ? makeRevokedProxy({ token: 'x', answer: 'y', context: '1:0xaaa' })
                  : step.badInput;
              const r = await svc.verify(as<VerifyInput>(badInput));
              expect(r.ok).toBe(false);
              expect(['malformed', 'bad_signature']).toContain((r as { ok: false; reason: string }).reason);
              continue;
            }
            clock.t += step.dt;
            // Prune expired tracked replays
            for (const [key, exp] of liveReplays) {
              if (exp <= clock.t) liveReplays.delete(key);
            }

            if (step.kind === 'issue') {
              const c = svc.issue(step.ctx);
              expect(c.expiresAt).toBe(clock.t + ttlMs);
              issued.push({
                token: c.token,
                answer: solveQuestion(c.question),
                context: step.ctx,
                expiresAt: c.expiresAt,
                partition: step.partition,
                attempts: 0,
                replayed: false,
              });
              continue;
            }

            if (issued.length === 0) continue;
            const target = issued[step.idx % issued.length] as TrackedChallenge;

            if (step.kind === 'wrong_ctx') {
              const otherCtx = `${target.context}:other`;
              const r = await svc.verify({ token: target.token, answer: target.answer, context: otherCtx });
              expect(r).toEqual({ ok: false, reason: 'bad_signature' });
              continue;
            }

            const part = step.kind === 'solve' || step.kind === 'wrong' ? step.partition : undefined;
            const ans =
              step.kind === 'solve' ? (step.wrapSpace ? `  ${target.answer.toUpperCase()}  ` : target.answer) : 'wrong';
            const r = await svc.verify({
              token: target.token,
              answer: ans,
              context: target.context,
              partition: part,
            });

            if (clock.t >= target.expiresAt) {
              expect(r).toEqual({ ok: false, reason: 'expired' });
              continue;
            }
            if (target.attempts >= maxAttempts) {
              expect(r).toEqual({ ok: false, reason: 'too_many_attempts' });
              continue;
            }

            if (step.kind === 'wrong') {
              target.attempts++;
              expect(r.ok).toBe(false);
              expect(['wrong_answer', 'too_many_attempts']).toContain((r as { ok: false; reason: string }).reason);
            } else {
              // solve
              if (r.ok) {
                expect(target.replayed).toBe(false);
                target.replayed = true;
                target.attempts++;
                liveReplays.set(target.token, target.expiresAt);
                // Immediate second verify must never succeed
                const again = await svc.verify({
                  token: target.token,
                  answer: target.answer,
                  context: target.context,
                  partition: part,
                });
                expect(again.ok).toBe(false);
                expect(['replayed', 'too_many_attempts']).toContain((again as { ok: false; reason: string }).reason);
              } else {
                const reason = (r as { ok: false; reason: string }).reason;
                if (target.replayed) {
                  expect(['replayed', 'too_many_attempts']).toContain(reason);
                } else {
                  expect(['replay_store_full', 'too_many_attempts']).toContain(reason);
                }
              }
            }
          }
          return true;
        },
      ),
      { seed: 2026122108, numRuns: 1500 },
    );
  });
});
