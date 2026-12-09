import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalizeAnswer } from './challenge-bank.js';
import { createChallengeService, type ChallengeService, type VerifyResult } from './challenge.js';

/**
 * Parser fuzz round 2: client-supplied challenge tokens and answers on the verify path. Oracle: verify never
 * throws or hangs, never accepts a wrong answer, a wrong context or a forged token, and a nonce is accepted at
 * most once whatever spelling of its token is presented.
 */

const SECRET = new Uint8Array(32).fill(1);
const OLD = new Uint8Array(48).fill(5);
const CTX = '11155111:0xabc';

function seeded(seed: number): (n: number) => Uint8Array {
  let i = 0;
  return (n) => createHash('sha256').update(`r2:${seed}:${i++}`).digest().subarray(0, n);
}

/** Independent solver for the question bank (same grammar as challenge.test.ts). */
function solve(q: string): string {
  let m: RegExpMatchArray | null;
  if ((m = /^What is (\d+) ([+\-*]) (\d+)\?$/u.exec(q))) {
    const a = Number(m[1]);
    const b = Number(m[3]);
    return String(m[2] === '+' ? a + b : m[2] === '-' ? a - b : a * b);
  }
  if ((m = /^What is (\d+) \* (\d+) \+ (\d+)\?$/u.exec(q))) return String(Number(m[1]) * Number(m[2]) + Number(m[3]));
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
  if ((m = /^Type the word "(\w+)" backwards\.$/u.exec(q))) return [...(m[1] as string)].reverse().join('');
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

async function timedVerify(svc: ChallengeService, input: Parameters<ChallengeService['verify']>[0]): Promise<VerifyResult> {
  const t0 = performance.now();
  const r = await svc.verify(input);
  expect(performance.now() - t0).toBeLessThan(250);
  return r;
}

const REASONS = ['malformed', 'bad_signature', 'expired', 'wrong_answer', 'too_many_attempts', 'replayed', 'replay_store_full'];

function inner(token: string): string {
  return Buffer.from(token, 'base64url').toString('utf8');
}

/** Grammar-aware token mutations: outer base64url, inner `v1.<exp>.<nonce>.<mac>` fields, and arbitrary strings. */
function tokenMutations(token: string): fc.Arbitrary<unknown> {
  const [ver, exp, nonce, mac] = inner(token).split('.') as [string, string, string, string];
  const enc = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');
  const b64char = fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_');
  return fc.oneof(
    fc.constant(token),
    // outer encoding: truncation, char flip, trailing/padding/standard-base64 characters, case flip
    fc.nat({ max: token.length }).map((i) => token.slice(0, i)),
    fc.tuple(fc.nat({ max: token.length - 1 }), b64char).map(([i, c]) => token.slice(0, i) + c + token.slice(i + 1)),
    fc.tuple(b64char, fc.nat({ max: 3 })).map(([c, n]) => token + c.repeat(n + 1)),
    fc.constantFrom(`${token}=`, `${token}==`, token.replace(/-/g, '+').replace(/_/g, '/'), token.toUpperCase(), ` ${token}`, `${token}\n`, `${token}\u200b`),
    // non-canonical final character of the outer encoding (same bytes, different spelling)
    b64char.map((c) => token.slice(0, -1) + c),
    // inner field mutations, re-encoded canonically
    fc.constantFrom(
      enc(`v2.${exp}.${nonce}.${mac}`), enc(`V1.${exp}.${nonce}.${mac}`), enc(`${ver}.0${exp}.${nonce}.${mac}`),
      enc(`${ver}.${exp}.${nonce}.${mac}.`), enc(`${ver}.${exp}.${nonce}`), enc(`${ver}.+${exp}.${nonce}.${mac}`),
      enc(`${ver}.${exp}.0.${nonce}.${mac}`), enc(`${ver}.${exp}e0.${nonce}.${mac}`), enc(`${ver}.${String(Number(exp) + 1)}.${nonce}.${mac}`),
      enc(`${ver}.${exp}.${nonce}=.${mac}`), enc(`${ver}.${exp}.${nonce}.${mac}=`), enc(`${ver}.${exp}.${nonce.toUpperCase()}.${mac}`),
      enc(`${ver}.${exp}.${nonce.slice(0, -1)}${nonce.endsWith('A') ? 'B' : 'A'}.${mac}`),
      enc(`${ver}.${exp}.${nonce}.${mac.slice(0, -1)}${mac.endsWith('A') ? 'B' : 'A'}`),
      enc(`${ver}.${exp}.${nonce}.${mac}\u0000`), enc(`${ver}.\uff11${exp.slice(1)}.${nonce}.${mac}`),
      `${enc(`${ver}.${exp}.${nonce}.${mac}`)}${enc('x')}`,
    ),
    fc.tuple(fc.nat({ max: 3 }), fc.string({ maxLength: 30 })).map(([i, junk]) => {
      const parts = [ver, exp, nonce, mac];
      parts[i] = junk;
      return enc(parts.join('.'));
    }),
    // hostile non-string values and arbitrary text
    fc.constantFrom<unknown>(undefined, null, 0, 1, NaN, true, [], {}, [token], { toString: () => token }, Buffer.from(token), 'A'.repeat(201), 'A'.repeat(200)),
    fc.string({ maxLength: 220 }),
    fc.string({ unit: b64char, maxLength: 220 }),
  );
}

function answerMutations(right: string): fc.Arbitrary<unknown> {
  return fc.oneof(
    fc.constantFrom<unknown>(
      right, ` ${right} `, right.toUpperCase(), `+${right}`, `0${right}`, `00${right}`, `${right}\u200b`, `\u202e${right}`,
      `${right}0`, `-${right}`, `${right}.0`, `${right}e0`, [...right].map((c) => (/[0-9]/.test(c) ? String.fromCharCode(0xff10 + Number(c)) : c)).join(''),
      [...right].map((c) => (/[0-9]/.test(c) ? String.fromCharCode(0x0660 + Number(c)) : c)).join(''),
      Number(right), [right], { toString: () => right }, null, undefined, '', 'x'.repeat(65), `${' '.repeat(70)}${right}`,
    ),
    fc.string({ maxLength: 70 }),
    fc.integer({ min: -1000, max: 1000 }).map(String),
  );
}

describe('challenge verify fuzz r2', () => {
  it('mutated tokens, answers, contexts and partitions: typed result, no throw, no bypass, one success per nonce', async () => {
    let successes = 0;
    let rejections = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.constantFrom<1 | 2 | 3>(1, 2, 3),
        fc.boolean(),
        async (seed, difficulty, signWithOld) => {
          const clock = { t: 1_700_000_000_000 };
          const issuer = createChallengeService({
            secrets: signWithOld ? [OLD] : [SECRET],
            difficulty,
            now: () => clock.t,
            randomBytes: seeded(seed),
            maxAttempts: 100,
          });
          const svc = createChallengeService({ secrets: [SECRET, OLD], difficulty, now: () => clock.t, maxAttempts: 100 });
          const c = issuer.issue(CTX);
          const right = solve(c.question);
          const tokens = fc.sample(tokenMutations(c.token), { seed, numRuns: 8 });
          const answers = fc.sample(answerMutations(right), { seed: seed + 1, numRuns: 8 });
          const contexts = fc.sample(
            fc.oneof(fc.constant<unknown>(CTX), fc.constantFrom<unknown>(`${CTX} `, CTX.toUpperCase(), `${CTX}\u200b`, '', 'x'.repeat(257), 1, null), fc.string({ maxLength: 20 })),
            { seed: seed + 2, numRuns: 8 },
          );
          const partitions = fc.sample(fc.oneof(fc.constant<unknown>(undefined), fc.constantFrom<unknown>('', 'p', 'x'.repeat(257), 7, null)), { seed: seed + 3, numRuns: 8 });
          let accepted = 0;
          for (let i = 0; i < 8; i++) {
            const input = { token: tokens[i], answer: answers[i], context: contexts[i], partition: partitions[i] };
            const r = await timedVerify(svc, input);
            if (r.ok) {
              accepted++;
              successes++;
              // only the genuine token bytes, the bound context and a correct answer can succeed
              expect(typeof input.token).toBe('string');
              expect(inner(input.token as string)).toBe(inner(c.token));
              expect(input.context).toBe(CTX);
              expect(normalizeAnswer(input.answer)).toBe(right);
            } else {
              rejections++;
              expect(Object.keys(r).sort()).toEqual(['ok', 'reason']);
              expect(REASONS).toContain(r.reason);
            }
          }
          // finally the genuine pair: it succeeds exactly when no spelling of this nonce succeeded before
          const g = await timedVerify(svc, { token: c.token, answer: right, context: CTX });
          expect(g.ok).toBe(accepted === 0);
          if (!g.ok) expect(g.reason).toBe('replayed');
          expect(accepted).toBeLessThanOrEqual(1);
          // expired tokens never succeed
          clock.t = c.expiresAt;
          const late = issuer.issue(CTX);
          clock.t = late.expiresAt;
          expect(await timedVerify(svc, { token: late.token, answer: solve(late.question), context: CTX })).toEqual({ ok: false, reason: 'expired' });
          expect(Object.prototype).not.toHaveProperty('polluted');
        },
      ),
      { seed: 0x51a7e20, numRuns: 400 },
    );
    expect(successes).toBeGreaterThan(0);
    expect(rejections).toBeGreaterThan(0);
  });

  it('a non-canonical outer spelling of a used token is still refused as replayed (replay keyed by nonce)', async () => {
    const svc = createChallengeService({ secrets: [SECRET], now: () => 1_700_000_000_000, randomBytes: seeded(42) });
    const c = svc.issue(CTX);
    const right = solve(c.question);
    expect(await svc.verify({ token: c.token, answer: right, context: CTX })).toEqual({ ok: true });
    const variants = fc.sample(tokenMutations(c.token), { seed: 7, numRuns: 300 });
    for (const t of variants) {
      const r = await svc.verify({ token: t, answer: right, context: CTX });
      expect(r.ok).toBe(false);
    }
  });

  it('arbitrary inputs of any type never throw', async () => {
    const svc = createChallengeService({ secrets: [SECRET], now: () => 1_700_000_000_000 });
    await fc.assert(
      fc.asyncProperty(fc.anything({ maxDepth: 2 }), fc.anything({ maxDepth: 2 }), fc.anything({ maxDepth: 2 }), fc.anything({ maxDepth: 1 }), async (token, answer, context, partition) => {
        const r = await timedVerify(svc, { token, answer, context, partition });
        expect(r.ok).toBe(false);
      }),
      { seed: 0x51a7e21, numRuns: 1500 },
    );
  });
});
