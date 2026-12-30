import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { RUNTIME_OPS, RailgunRuntimeError, decodeRuntimeReply, decodeRuntimeRequest } from './protocol.js';
import { OPEN_ID, VECTOR_EPOCH, replyVectors, requestVectors } from './vectors.testutil.js';

const RUNS = { numRuns: 1_000 };
/** Decodes both ways. Every refusal must be a RailgunRuntimeError. */
function decodeAll(m: unknown): void {
  const tries = [(): unknown => decodeRuntimeRequest(m, VECTOR_EPOCH), ...RUNTIME_OPS.map((op) => (): unknown => decodeRuntimeReply(m, VECTOR_EPOCH, () => op))];
  for (const f of tries) {
    try {
      f();
    } catch (e) {
      if (!(e instanceof RailgunRuntimeError)) throw e;
    }
  }
}
type Dict = Record<string, unknown>;
const ALL = [...requestVectors(), ...replyVectors()].filter((v) => !v.name.includes('exactly')).map((v) => v.message);
const valid = (n: number): unknown => structuredClone(ALL[n]);
const paths = (v: unknown, path: readonly string[] = []): (readonly string[])[] => (typeof v === 'object' && v !== null && !(v instanceof ArrayBuffer)
  ? Object.entries(v).flatMap(([k, x]) => [[...path, k], ...paths(x, [...path, k])]) : []);
const anything = fc.anything({ withBigInt: true, withDate: true, withMap: true, withNullPrototype: true, withObjectString: true, withSet: true, withSparseArray: true, withTypedArray: true });

describe('decoder fuzz', () => {
  it('RT-P06: any value is decoded or refused with RailgunRuntimeError', () => {
    fc.assert(fc.property(anything, decodeAll), RUNS);
  });
  it('RT-P06: a valid message with one value replaced never throws another error type', () => {
    fc.assert(fc.property(fc.nat(ALL.length - 1), fc.nat(), anything, (n, k, v) => {
      const m = valid(n);
      const list = paths(m);
      const path = list[k % list.length] as readonly string[];
      (path.slice(0, -1).reduce((o, x) => o[x] as Dict, m as Dict))[path.at(-1) as string] = v;
      decodeAll(m);
    }), RUNS);
  });
  it('RT-P06: an accessor anywhere is refused and never runs', () => {
    fc.assert(fc.property(fc.nat(ALL.length - 1), fc.nat(), (n, k) => {
      const m = valid(n);
      const list = paths(m);
      const path = list[k % list.length] as readonly string[];
      const holder = path.slice(0, -1).reduce((o, x) => o[x] as Dict, m as Dict);
      const key = path.at(-1) as string;
      const real = holder[key];
      let ran = 0;
      Object.defineProperty(holder, key, { enumerable: true, configurable: true, get: () => { ran++; return real; } });
      let accepted = false;
      for (const f of [(): unknown => decodeRuntimeRequest(m, VECTOR_EPOCH), ...RUNTIME_OPS.map((op) => (): unknown => decodeRuntimeReply(m, VECTOR_EPOCH, () => op))]) {
        try {
          f();
          accepted = true;
        } catch (e) {
          if (!(e instanceof RailgunRuntimeError)) throw e;
        }
      }
      expect([accepted, ran]).toEqual([false, 0]);
    }), RUNS);
  });
  it('RT-P06: a buffer with its own byteLength, a hostile proxy and a deep or circular object are refused', () => {
    let ran = 0;
    const lying = Object.defineProperty(new ArrayBuffer(31), 'byteLength', { get: () => { ran++; return 32; } });
    const boot = requestVectors().find((v) => v.op === 'boot')?.message as { args: Dict };
    boot.args['storeKey'] = lying;
    expect(() => decodeRuntimeRequest(boot, VECTOR_EPOCH)).toThrow(RailgunRuntimeError);
    expect(ran).toBe(0);
    const throwing = new Proxy({}, { ownKeys: () => { throw new TypeError('trap'); }, getPrototypeOf: () => { throw new TypeError('trap'); } });
    const circular: Dict = {};
    circular['p'] = circular;
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    for (const m of [throwing, circular, deep, { p: deep }]) {
      decodeAll(m);
      expect(() => decodeRuntimeReply(m, VECTOR_EPOCH, () => 'engine.status')).toThrow(RailgunRuntimeError);
    }
    expect(() => decodeRuntimeReply({ p: 'ghostpay.railgun-runtime', v: 1, epoch: VECTOR_EPOCH, id: OPEN_ID, t: 'evt', kind: 'progress', n: 1 }, VECTOR_EPOCH, () => { throw new TypeError('caller'); })).toThrow(RailgunRuntimeError);
  });
});
