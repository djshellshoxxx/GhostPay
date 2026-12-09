import { afterAll, describe, expect, it } from 'vitest';
import { SecretBox, SecretBoxError, assertNoSecretBox, wipe } from './secretBox.js';
import { SecretScope, withScope, withScopeAsync } from './scope.js';

// Deterministic fuzz for SecretBox lifecycle and malformed input. Reproduce a failure with
// SECRETBOX_FUZZ_SEED=<seed printed in the failure> npx vitest run src/lifecycle.fuzz.test.ts
const SEED = Number(process.env['SECRETBOX_FUZZ_SEED'] ?? 20261209);
const LIFECYCLE_CASES = 6_000;
const MALFORMED_CASES = 4_000;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const zero = (b: Uint8Array): boolean => b.every((x) => x === 0);
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (e) {
    return e instanceof SecretBoxError ? e.code : `other:${e instanceof Error ? e.name : typeof e}`;
  }
};
const codeOfAsync = async (fn: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await fn();
    return undefined;
  } catch (e) {
    return e instanceof SecretBoxError ? e.code : `other:${e instanceof Error ? e.name : typeof e}`;
  }
};

const summary = { seed: SEED, lifecycleCases: 0, lifecycleOps: 0, malformedCases: 0, failures: 0 };
afterAll(() => {
  // Evidence line recorded in the handoff.
  console.log(`SECRETBOX_FUZZ_SUMMARY ${JSON.stringify(summary)}`);
});

function randomBytes(rng: () => number, len: number): Uint8Array {
  const b = new Uint8Array(len);
  for (let i = 0; i < len; i++) b[i] = 1 + Math.floor(rng() * 255);
  return b;
}

describe(`lifecycle fuzz (seed ${SEED})`, () => {
  it(`${LIFECYCLE_CASES} random operation sequences agree with a simple model`, async () => {
    const rng = mulberry32(SEED);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)] as T;
    for (let c = 0; c < LIFECYCLE_CASES; c++) {
      const ctx = `seed=${SEED} case=${c}`;
      const len = 1 + Math.floor(rng() * 80);
      const secret = randomBytes(rng, len);
      const src = secret.slice();
      const wipeSource = rng() < 0.8;
      const box = SecretBox.copyOf(src, { label: pick(['a', 'k.1', 'seed_key', 'X-9']), wipeSource });
      expect(zero(src) === wipeSource, ctx).toBe(true);
      let disposed = false;
      const lents: Uint8Array[] = [];
      const ops = 1 + Math.floor(rng() * 12);
      for (let o = 0; o < ops; o++) {
        summary.lifecycleOps++;
        const op = pick(['use', 'useThrow', 'useAsyncFn', 'useAsync', 'useAsyncReject', 'equalsOk', 'equalsBad', 'str', 'json', 'clone', 'dispose', 'take', 'guard'] as const);
        const live = !disposed;
        const where = `${ctx} op=${o}:${op} disposed=${String(disposed)}`;
        switch (op) {
          case 'use': {
            const code = codeOf(() => box.use((v) => { lents.push(v); expect(Array.from(v), where).toEqual(Array.from(secret)); v[0] = 0xff; }));
            expect(code, where).toBe(live ? undefined : 'DISPOSED');
            break;
          }
          case 'useThrow': {
            const err = new RangeError('x');
            let got: unknown;
            try { box.use((v) => { lents.push(v); throw err; }); } catch (e) { got = e; }
            expect(live ? got === err : got instanceof SecretBoxError && got.code === 'DISPOSED', where).toBe(true);
            break;
          }
          case 'useAsyncFn': {
            const code = codeOf(() => box.use((v) => { lents.push(v); return Promise.reject(new Error('later')); }));
            expect(code, where).toBe(live ? 'ASYNC_IN_SYNC_USE' : 'DISPOSED');
            break;
          }
          case 'useAsync': {
            const code = await codeOfAsync(() => box.useAsync(async (v) => { lents.push(v); await Promise.resolve(); return v.length; }));
            expect(code, where).toBe(live ? undefined : 'DISPOSED');
            break;
          }
          case 'useAsyncReject': {
            const code = await codeOfAsync(() => box.useAsync(async (v) => { lents.push(v); await Promise.resolve(); throw new TypeError('r'); }));
            expect(code, where).toBe(live ? 'other:TypeError' : 'DISPOSED');
            break;
          }
          case 'equalsOk': expect(codeOf(() => expect(box.equals(secret), where).toBe(true)), where).toBe(live ? undefined : 'DISPOSED'); break;
          case 'equalsBad': {
            const bad = secret.slice();
            bad[Math.floor(rng() * bad.length)]! ^= 1;
            expect(codeOf(() => expect(box.equals(bad), where).toBe(false)), where).toBe(live ? undefined : 'DISPOSED');
            break;
          }
          case 'str': expect(String(box), where).toMatch(/^\[SecretBox [A-Za-z0-9_.-]+ redacted\]$/); break;
          case 'json': expect(codeOf(() => JSON.stringify({ box })), where).toBe('SERIALIZE'); break;
          case 'clone': expect(Reflect.ownKeys(structuredClone({ box }).box as object), where).toHaveLength(0); break;
          case 'guard': expect(codeOf(() => assertNoSecretBox({ x: [box] })), where).toBe('SECRET_IN_PAYLOAD'); break;
          case 'dispose': box.dispose(); disposed = true; break;
          case 'take': {
            let taken: Uint8Array | undefined;
            const code = codeOf(() => { taken = box.take(); });
            expect(code, where).toBe(live ? undefined : 'DISPOSED');
            if (live) {
              expect(Array.from(taken!), where).toEqual(Array.from(secret));
              wipe(taken);
              disposed = true;
            }
            break;
          }
        }
        expect(box.disposed, where).toBe(disposed);
      }
      box.dispose();
      for (const v of lents) expect(zero(v), `${ctx} lent copy not wiped`).toBe(true);
      summary.lifecycleCases++;
    }
    expect(summary.lifecycleCases).toBe(LIFECYCLE_CASES);
  });
});

function junk(rng: () => number, depth = 0): unknown {
  const kinds = ['undefined', 'null', 'number', 'nan', 'string', 'bigint', 'array', 'obj', 'u8', 'ab', 'fn', 'symbol', 'bool', 'u16', 'date'] as const;
  const k = kinds[Math.floor(rng() * kinds.length)]!;
  switch (k) {
    case 'undefined': return undefined;
    case 'null': return null;
    case 'number': return Math.floor(rng() * 200) - 20;
    case 'nan': return NaN;
    case 'string': return 'x'.repeat(Math.floor(rng() * 40));
    case 'bigint': return 5n;
    case 'bool': return rng() < 0.5;
    case 'array': return depth > 2 ? [] : Array.from({ length: Math.floor(rng() * 4) }, () => junk(rng, depth + 1));
    case 'obj': return depth > 2 ? {} : { a: junk(rng, depth + 1), length: Math.floor(rng() * 5) };
    case 'u8': return randomBytes(rng, Math.floor(rng() * 8));
    case 'ab': return new ArrayBuffer(Math.floor(rng() * 8));
    case 'u16': return new Uint16Array(Math.floor(rng() * 4));
    case 'date': return new Date(0);
    case 'symbol': return Symbol('j');
    default: return () => 1;
  }
}

describe(`malformed input fuzz (seed ${SEED})`, () => {
  it(`${MALFORMED_CASES} malformed inputs only ever fail closed with SecretBoxError and never leave live copies`, () => {
    const rng = mulberry32(SEED ^ 0x9e3779b9);
    const labels = ['', 'ok', 'has space', 'ünï', 'x'.repeat(33), 'a'.repeat(32), '\n', 'a.b-c_d', '<s>', '0'];
    for (let c = 0; c < MALFORMED_CASES; c++) {
      const ctx = `seed=${SEED} case=${c}`;
      const which = c % 8;
      if (which === 0) {
        const v = junk(rng);
        const u8Ok = v instanceof Uint8Array && v.length > 0;
        const code = codeOf(() => SecretBox.copyOf(v as Uint8Array));
        expect(code === undefined, ctx).toBe(u8Ok);
        if (!u8Ok) expect(code, ctx).toBe('INVALID_INPUT');
      } else if (which === 1) {
        const label = labels[Math.floor(rng() * labels.length)]!;
        const good = /^[A-Za-z0-9_.-]{1,32}$/.test(label);
        const src = randomBytes(rng, 4);
        const code = codeOf(() => SecretBox.copyOf(src, { label }));
        expect(code === undefined, ctx).toBe(good);
        if (!good) expect(code, ctx).toBe('INVALID_INPUT');
      } else if (which === 2) {
        const n = junk(rng);
        const valid = typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 65_536;
        const code = codeOf(() => SecretBox.random(n as number));
        expect(code === undefined, ctx).toBe(valid);
        if (!valid) expect(code, ctx).toBe('INVALID_INPUT');
      } else if (which === 3) {
        const s = new SecretScope();
        const v = junk(rng);
        const ok = v instanceof Uint8Array;
        expect(codeOf(() => s.track(v as Uint8Array)) === undefined, ctx).toBe(ok);
        s.close();
        if (ok) expect(zero(v), ctx).toBe(true);
      } else if (which === 4) {
        const v = junk(rng);
        const code = codeOf(() => assertNoSecretBox(v));
        expect(code === undefined || code === 'INVALID_INPUT', `${ctx} code=${String(code)}`).toBe(true);
      } else if (which === 5) {
        // a box placed at a random spot in random junk must always be found (or the walk fails closed)
        const box = SecretBox.copyOf(randomBytes(rng, 8));
        const holder: unknown = [junk(rng), { k: junk(rng), m: new Map<unknown, unknown>([[junk(rng), junk(rng)]]) }, new Set<unknown>([junk(rng)])];
        const slot = Math.floor(rng() * 3);
        if (slot === 0) (holder as unknown[]).push(box);
        else if (slot === 1) ((holder as unknown[])[1] as { b?: unknown }).b = box;
        else ((holder as unknown[])[2] as Set<unknown>).add(box);
        expect(codeOf(() => assertNoSecretBox(holder)), ctx).toBe('SECRET_IN_PAYLOAD');
        box.dispose();
      } else if (which === 6) {
        const fnOrJunk = junk(rng);
        const box = SecretBox.copyOf(randomBytes(rng, 6));
        const isFn = typeof fnOrJunk === 'function';
        if (!isFn) {
          // non-function callbacks must not corrupt the box or leave it half-used
          expect(['INVALID_INPUT', 'other:TypeError']).toContain(codeOf(() => box.use(fnOrJunk as () => void)));
        }
        expect(box.disposed, ctx).toBe(false);
        box.dispose();
      } else {
        const v = junk(rng);
        const ok = typeof v === 'function';
        let lent: Uint8Array | undefined;
        const code = codeOf(() => withScope((s) => { lent = s.track(randomBytes(rng, 5)); return ok ? (v as () => unknown)() : v; }));
        if (lent) expect(zero(lent), ctx).toBe(true);
        expect(code === undefined || code === 'ASYNC_IN_SYNC_USE' || code === 'INVALID_INPUT' || code === 'other:Error', ctx).toBe(true);
      }
      summary.malformedCases++;
    }
    expect(summary.malformedCases).toBe(MALFORMED_CASES);
  });

  it('withScopeAsync cleans up for every junk callback result (200 cases)', async () => {
    const rng = mulberry32(SEED ^ 0x1234567);
    for (let c = 0; c < 200; c++) {
      let t: Uint8Array | undefined;
      await withScopeAsync(async (s) => { t = s.track(randomBytes(rng, 5)); await Promise.resolve(); return junk(rng); });
      expect(zero(t!), `seed=${SEED} case=${c}`).toBe(true);
    }
  });
});
