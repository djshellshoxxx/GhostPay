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

describe('limits of the copy step', () => {
  // No schema is as deep, as wide or as large as these limits, so a refusal of a known op does not show them. A request
  // with an unknown op does: it is `unsupported-op` when the copy step let it through, and `bad-request` when not.
  const P = 'ghostpay.railgun-runtime';
  const probe = (args: unknown): string => code(() => request({ p: P, v: 1, epoch: VECTOR_EPOCH, id: 1, t: 'req', op: 'none', args }));
  const PASSED = 'unsupported-op';
  const REFUSED = 'bad-request';
  const nested = (levels: number, wrap: (v: unknown) => unknown): unknown => Array.from({ length: levels }).reduce(wrap, 1);
  /** String values of the envelope. */
  const ENVELOPE = `${P}${VECTOR_EPOCH}reqnone`.length;
  /** Fields of the envelope. */
  const FIELDS = 7;

  it.each([['objects', (v: unknown) => ({ v })], ['lists', (v: unknown) => [v]], ['objects without a prototype', (v: unknown) => Object.assign(Object.create(null) as Dict, { v })]] as const)('WP1-R3 RT-P04: %s: depth 6 passes the copy step, depth 7 does not', (_name, wrap) => {
    // The message itself is the first level.
    expect([probe(nested(5, wrap)), probe(nested(6, wrap)), probe(nested(7, wrap))]).toEqual([PASSED, REFUSED, REFUSED]);
  });
  it('WP1-R3 RT-P04: buffers count with their size, together with the text', () => {
    const room = 64 * 1024 - ENVELOPE;
    expect([probe({ a: new ArrayBuffer(room) }), probe({ a: new ArrayBuffer(room + 1) })]).toEqual([PASSED, REFUSED]);
    expect([probe([new ArrayBuffer(room - 5), 'x'.repeat(5)]), probe([new ArrayBuffer(room - 5), 'x'.repeat(6)]), probe([new ArrayBuffer(room - 5), new ArrayBuffer(6)])]).toEqual([PASSED, REFUSED, REFUSED]);
  });
  it('WP1-R3 WP1-R4 RT-P04: a message has at most 512 values, fields and list items together', () => {
    const list = (n: number): number[] => new Array<number>(n).fill(0);
    const fields = (n: number): Dict => Object.fromEntries(list(n).map((_, i) => [`k${String(i)}`, 0]));
    const room = 512 - FIELDS;
    expect([probe(list(room)), probe(list(room + 1))]).toEqual([PASSED, REFUSED]);
    expect([probe(fields(room)), probe(fields(room + 1))]).toEqual([PASSED, REFUSED]);
    expect([probe({ a: list(200), b: list(room - 202) }), probe({ a: list(200), b: list(room - 201) })]).toEqual([PASSED, REFUSED]);
  });
  it('WP1-R4: an object with too many keys is refused before one of its values is read', () => {
    const wide = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`k${String(i)}`, 0]));
    let read = 0;
    const counted = new Proxy(wide, { getOwnPropertyDescriptor: (o, k) => { read++; return Reflect.getOwnPropertyDescriptor(o, k); } });
    expect(code(() => reply({ p: P, v: 1, epoch: VECTOR_EPOCH, id: OPEN_ID, t: 'res', ok: true, value: counted }, 'engine.status'))).toBe('protocol');
    expect(read).toBe(0);
  });
  it('WP1-R4: a small message that repeats one list again and again is refused at the same limit', () => {
    // Structured clone keeps shared references: five lists of 64 items stand for 64^5 values.
    const shared = nested(5, (v) => new Array<unknown>(64).fill(v));
    const m = structuredClone({ p: P, v: 1, epoch: VECTOR_EPOCH, id: OPEN_ID, t: 'res', ok: true, value: shared });
    const before = performance.now();
    expect(code(() => reply(m, 'engine.status'))).toBe('protocol');
    expect(performance.now() - before).toBeLessThan(5_000);
    expect(probe(nested(3, (v) => new Array<unknown>(64).fill(v)))).toBe(REFUSED);
  });
  it('a decoder with a malformed epoch accepts nothing', () => {
    for (const epoch of ['', 'x', VECTOR_EPOCH.toUpperCase(), `${VECTOR_EPOCH}0`]) {
      const m = { p: P, v: 1, epoch, id: 1, t: 'req', op: 'engine.status', args: {} };
      expect(code(() => decodeRuntimeRequest(m, epoch))).toBe('bad-request');
    }
  });
});

describe('verification key of engine.artifacts', () => {
  const vector = (): { value: Dict } => replyVectors().find((v) => v.op === 'engine.artifacts')?.message as { value: Dict };
  const KEY = JSON.parse(vector().value['vkey'] as string) as Dict;
  /** The key text the client gets, or the code of the refusal. */
  const decoded = (vkey: unknown): string => {
    let out = '';
    const c = code(() => { out = (reply({ ...vector(), value: { ...vector().value, vkey } }, 'engine.artifacts') as { value: { vkey: string } }).value.vkey; });
    return c === 'accepted' ? out : c;
  };
  const changed = (over: Dict): string => decoded(JSON.stringify({ ...KEY, ...over }));
  const words = 'abandon '.repeat(11) + 'about';

  it('WP1-R2: a real key passes, also as an indented file and with the most points', () => {
    expect(JSON.parse(decoded(JSON.stringify(KEY)))).toEqual(KEY);
    expect(decoded(JSON.stringify(KEY, null, 1))).toBe(JSON.stringify(KEY));
    const [point] = KEY['IC'] as unknown[];
    const widest = { ...KEY, nPublic: 63, IC: new Array<unknown>(64).fill(point) };
    expect(JSON.parse(decoded(JSON.stringify(widest)))).toEqual(widest);
  });
  it('WP1-R2: a key with one field more, one less or of another kind is refused', () => {
    expect(decoded('{}')).toBe('protocol');
    // `JSON.parse` turns its input into text first, so a list around the right text would parse.
    expect(decoded([JSON.stringify(KEY)])).toBe('protocol');
    expect(decoded(JSON.stringify({ seed: words }))).toBe('protocol');
    for (const k of Object.keys(KEY)) expect([k, changed({ [k]: undefined }), changed({ [k]: words }), changed({ [k]: words.split(' ') }), changed({ [k]: { [words]: '1' } })]).toEqual([k, 'protocol', 'protocol', 'protocol', 'protocol']);
    for (const over of [
      { seed: words }, { [words]: 1 }, { curve: 'bls12381' }, { protocol: 'plonk' }, { nPublic: '5' }, { nPublic: 0 }, { nPublic: 64 }, { vk_alpha_1: ['1', '2'] }, { vk_alpha_1: ['01', '2', '1'] }, { vk_alpha_1: [1, 2, 1] },
      { vk_beta_2: [['1', '2'], ['1', '2']] }, { vk_alphabeta_12: [] }, { IC: [['1', '2', '1']] }, { IC: new Array(65).fill(['1', '2', '1']) }, { IC: [['1', '2', '1'], ['1', words, '1']] },
    ]) expect([over, changed(over)]).toEqual([over, 'protocol']);
  });
  it('WP1-R2: only checked fields leave the decoder, so a key name that is written twice carries nothing', () => {
    const twice = `{"protocol":${JSON.stringify(words)},${JSON.stringify(KEY).slice(1)}`;
    expect((JSON.parse(twice) as Dict)['protocol']).toBe('groth16');
    expect(decoded(twice)).toBe(JSON.stringify(KEY));
  });
});

describe('seed words', () => {
  it('RT-P05 WP1-R2: only wallet.create has a response field that can hold them, also inside JSON text', () => {
    const words = 'abandon '.repeat(11) + 'about';
    const carriers = new Set<string>();
    const list = replyVectors();
    const inJson = (base: object): string[] => [{ seed: words }, { ...base, seed: words }, { ...base, protocol: words }, { ...base, IC: words.split(' ') }, { ...base, [words]: 1 }].map((x) => JSON.stringify(x));
    list.forEach((v) => {
      const leaves = (x: unknown, path: readonly string[]): (readonly string[])[] =>
        typeof x === 'object' && x !== null && !(x instanceof ArrayBuffer) ? Object.entries(x).flatMap(([k, y]) => leaves(y, [...path, k])) : [path];
      for (const path of leaves(v.message, [])) {
        const key = path.at(-1);
        if (key === undefined) continue;
        const old = at(v.message, path.slice(0, -1))[key];
        const json = inJson(typeof old === 'string' && old.startsWith('{') ? JSON.parse(old) as object : {});
        for (const seed of [words, words.split(' '), new TextEncoder().encode(words).buffer, new TextEncoder().encode(words), ...json]) {
          const m = structuredClone(v.message);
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
