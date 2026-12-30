import { describe, expect, it } from 'vitest';
import { RUNTIME_ERROR_CODES, RUNTIME_OPS, RailgunRuntimeError, decodeRuntimeReply, decodeRuntimeRequest, encodeRuntimeRequest, type RuntimeOp } from './protocol.js';
import { OPEN_ID, VECTOR_CODES, VECTOR_EPOCH, VECTOR_OPS, replyVectors, requestVectors } from './vectors.testutil.js';

const request = (m: unknown): unknown => decodeRuntimeRequest(m, VECTOR_EPOCH);
const reply = (m: unknown, op: RuntimeOp): unknown => decodeRuntimeReply(m, VECTOR_EPOCH, (id) => (id === OPEN_ID ? op : undefined));
/** The code of the refusal, or `accepted`. Any other error type fails the test. */
const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof RailgunRuntimeError) return e.code;
    throw e;
  }
  return 'accepted';
};
type Dict = Record<string, unknown>;

describe('protocol vectors', () => {
  it('RT-P02: the vectors name every op and every error code, and hold valid and invalid cases for every op in both directions', () => {
    expect([...RUNTIME_OPS].sort()).toEqual([...VECTOR_OPS].sort());
    expect([...RUNTIME_ERROR_CODES]).toEqual(VECTOR_CODES);
    for (const list of [requestVectors(), replyVectors()]) {
      for (const op of RUNTIME_OPS) expect([op, list.some((v) => v.op === op && v.invalid.length > 0)]).toEqual([op, true]);
    }
  });
  it.each(requestVectors())('RT-P02: request round trip: $name', ({ op, message }) => {
    const { id, args } = message as { id: number; args: Dict };
    expect(request(message)).toEqual(message);
    expect(encodeRuntimeRequest(VECTOR_EPOCH, id, op, args as never)).toEqual(message);
    expect(request(structuredClone(message))).toEqual(message);
  });
  it.each(replyVectors())('RT-P02: reply round trip: $name', ({ op, message }) => {
    expect(reply(message, op)).toEqual(message);
    expect(reply(structuredClone(message), op)).toEqual(message);
  });
  it.each(requestVectors().flatMap((v) => v.invalid.map((c) => ({ ...c, of: v.name }))))('RT-P01 RT-P03 RT-P04: request refused: $of: $name', ({ message, code: want }) => {
    expect(code(() => request(message))).toBe(want ?? 'bad-request');
  });
  it.each(replyVectors().flatMap((v) => v.invalid.map((c) => ({ ...c, of: v.name, op: v.op }))))('RT-P01 RT-P03 RT-P04: reply refused: $of: $name', ({ message, op }) => {
    expect(code(() => reply(message, op))).toBe('protocol');
  });
});

/** Every object inside a message, with its path. */
function objects(v: unknown, path: readonly string[] = []): readonly (readonly string[])[] {
  if (typeof v !== 'object' || v === null || v instanceof ArrayBuffer) return [];
  return [...(Array.isArray(v) ? [] : [path]), ...Object.entries(v).flatMap(([k, x]) => objects(x, [...path, k]))];
}
const at = (m: unknown, path: readonly string[]): Dict => path.reduce((o, k) => o[k] as Dict, m as Dict);

describe('closed schema', () => {
  it('RT-P01: every object of every message refuses one key more and one key less', () => {
    let tried = 0;
    const both: [() => ReturnType<typeof requestVectors>, (m: unknown, op: RuntimeOp) => unknown][] = [[requestVectors, request], [replyVectors, reply]];
    for (const [list, decode] of both) {
      const base = list();
      base.forEach((v, n) => {
        const fresh = (): unknown => list()[n]?.message;
        for (const path of objects(v.message)) {
          const more = fresh();
          at(more, path)['unknown'] = null;
          expect([v.name, path, 'more', code(() => decode(more, v.op))]).not.toContain('accepted');
          for (const k of Object.keys(at(v.message, path))) {
            const less = fresh();
            delete at(less, path)[k];
            expect([v.name, path, k, code(() => decode(less, v.op))]).not.toContain('accepted');
            tried++;
          }
        }
      });
    }
    expect(tried).toBeGreaterThan(400);
  });
  it('RT-P01: a symbol key, a __proto__ key, a list with extra keys, a hole and a class instance are refused', () => {
    const [verify] = requestVectors().filter((v) => v.op === 'prover.verify');
    const withArgs = (f: (a: Dict) => void): unknown => {
      const m = verify?.message as { args: Dict };
      const copy = { ...m, args: { ...m.args } };
      f(copy.args);
      return copy;
    };
    expect(code(() => request(withArgs(() => undefined)))).toBe('accepted');
    expect(code(() => request(withArgs((a) => Object.assign(a, { [Symbol('x')]: 1 }))))).toBe('bad-request');
    expect(code(() => request(withArgs((a) => Object.defineProperty(a, '__proto__', { value: {}, enumerable: true }))))).toBe('bad-request');
    expect(code(() => request(withArgs((a) => (a['publicSignals'] = Object.assign(['1'], { more: '1' })))))).toBe('bad-request');
    const hole = ['1'];
    hole[2] = '3';
    expect(code(() => request(withArgs((a) => (a['publicSignals'] = hole))))).toBe('bad-request');
    expect(code(() => request(withArgs((a) => (a['publicSignals'] = new Array<string>(2 ** 32 - 1)))))).toBe('bad-request');
    expect(code(() => request(withArgs((a) => (a['vkey'] = new Date(0)))))).toBe('bad-request');
    expect(code(() => request({ ...(verify?.message as Dict), args: new (class Args { public x = 1; })() }))).toBe('bad-request');
  });
  it('RT-P01: events only belong to the ops that send them', () => {
    const kinds = Object.fromEntries(RUNTIME_OPS.map((op) => [op, (['progress', 'checkpoint'] as const).filter((kind) =>
      code(() => reply({ p: 'ghostpay.railgun-runtime', v: 1, epoch: VECTOR_EPOCH, id: OPEN_ID, t: 'evt', kind, n: 1 }, op)) === 'accepted')]));
    expect(Object.fromEntries(Object.entries(kinds).filter(([, k]) => k.length > 0))).toEqual({
      'engine.sync': ['progress'], 'engine.proveTransfer': ['progress'], 'engine.proveUnshield': ['progress'], 'restore.scan': ['checkpoint'],
    });
  });
  it('RT-P01: every error code of the list is accepted in a refusal and in a fatal message', () => {
    for (const c of RUNTIME_ERROR_CODES) {
      const base = { p: 'ghostpay.railgun-runtime', v: 1, epoch: VECTOR_EPOCH };
      expect(reply({ ...base, id: OPEN_ID, t: 'res', ok: false, code: c }, 'engine.status')).toMatchObject({ ok: false, code: c });
      expect(reply({ ...base, id: 0, t: 'fatal', code: c }, 'engine.status')).toMatchObject({ t: 'fatal', code: c });
    }
  });
});

describe('seed words', () => {
  it('RT-P05: only wallet.create has a response field that can hold them', () => {
    const words = 'abandon '.repeat(11) + 'about';
    const carriers = new Set<string>();
    const list = replyVectors();
    list.forEach((v, n) => {
      const leaves = (x: unknown, path: readonly string[]): (readonly string[])[] =>
        typeof x === 'object' && x !== null && !(x instanceof ArrayBuffer) ? Object.entries(x).flatMap(([k, y]) => leaves(y, [...path, k])) : [path];
      for (const path of leaves(v.message, [])) {
        for (const seed of [words, words.split(' '), new TextEncoder().encode(words).buffer, new TextEncoder().encode(words)]) {
          const m = replyVectors()[n]?.message;
          const key = path.at(-1);
          if (key === undefined) continue;
          at(m, path.slice(0, -1))[key] = seed;
          if (code(() => reply(m, v.op)) === 'accepted') carriers.add(`${v.op} ${path.join('.')}`);
        }
      }
    });
    expect([...carriers]).toEqual(['wallet.create value.mnemonic']);
  });
});

describe('errors', () => {
  it('a refusal has a fixed message that names no value', () => {
    try {
      request({ p: 'ghostpay.railgun-runtime', secret: 'abandon about' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(RailgunRuntimeError);
      expect((e as Error).name).toBe('RailgunRuntimeError');
      expect((e as Error).message).toBe('RAILGUN runtime: bad-request');
      expect((e as Error).cause).toBeUndefined();
    }
  });
});
