import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { approve, buildTx, directSweep, routerPayment } from './build.testutil.js';
import { decodeTx } from './decode.js';
import type { Hex, TxInput } from './types.js';

/**
 * GP-TX-DECODE-01 qualification: untrusted calldata never throws out of decodeTx and never yields an authorized
 * intent unless it is the exact canonical encoding of that intent. Seeded and reproducible (failing seed is printed
 * by fast-check). Synthetic fixtures only.
 */
const SEED = 0x47505844; // "GPXD"
const RUNS = 10_000;

const bases: Record<string, TxInput> = {
  payERC20: buildTx(routerPayment({ method: 'payERC20' })),
  payERC20WithPermit: buildTx(routerPayment({ method: 'payERC20WithPermit' })),
  payNative: buildTx(routerPayment({ token: 'native', gross: 10n ** 18n })),
  approve: buildTx(approve()),
  transfer: buildTx(directSweep({ token: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' })),
};
const names = Object.keys(bases);

const word = fc.oneof(
  fc.bigInt({ min: 0n, max: (1n << 256n) - 1n }),
  fc.bigInt({ min: 0n, max: 1n << 64n }),
  fc.constantFrom(0n, 1n, 27n, 28n, 255n, 256n, (1n << 53n) - 1n, 1n << 53n, 1n << 160n, (1n << 255n), (1n << 256n) - 1n),
);
const w64 = (w: bigint) => w.toString(16).padStart(64, '0');
const hexBytes = (max: number) => fc.uint8Array({ maxLength: max }).map((b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''));

type Mutation = { base: string; kind: number; at: number; w: bigint; extra: string };
const mutation: fc.Arbitrary<Mutation> = fc.record({
  base: fc.constantFrom(...names),
  kind: fc.nat({ max: 5 }),
  at: fc.nat({ max: 4000 }),
  w: word,
  extra: hexBytes(80),
});

function mutate(m: Mutation): { tx: TxInput; data: string } {
  const base = bases[m.base]!;
  const sel = base.data.slice(2, 10);
  const body = base.data.slice(10);
  const words = Math.max(1, Math.floor(body.length / 64));
  let data: string;
  switch (m.kind) {
    case 0: { // replace one word
      const i = m.at % words;
      data = sel + body.slice(0, i * 64) + w64(m.w) + body.slice(i * 64 + 64);
      break;
    }
    case 1: // truncate (any hex-char length, odd lengths included)
      data = base.data.slice(2, 2 + (m.at % base.data.length));
      break;
    case 2: // append bytes
      data = base.data.slice(2) + m.extra;
      break;
    case 3: { // flip one nibble
      const i = m.at % base.data.length;
      const c = base.data[i]!;
      data = base.data.slice(2, i) + (c === '0' ? '1' : '0') + base.data.slice(i + 1);
      break;
    }
    case 4: // random selector-prefixed garbage
      data = sel + m.extra + w64(m.w);
      break;
    default: // fully random bytes
      data = m.extra + w64(m.w);
  }
  return { tx: { ...base, data: `0x${data}` }, data: `0x${data}` };
}

/** The test builder fixes the permit signature (v,r,s = head words 7-9); the intent does not carry it, so mask it. */
const maskSig = (d: string, base: string) =>
  (base === 'payERC20WithPermit' ? `${d.slice(0, 10 + 7 * 64)}${'0'.repeat(192)}${d.slice(10 + 10 * 64)}` : d).toLowerCase();

const bigintSafe = (_k: string, v: unknown): unknown => (typeof v === 'bigint' ? `${v}n` : v);

/** Gas fields only when present (exactOptionalPropertyTypes). */
const gasOf = (t: TxInput): Partial<TxInput> => ({
  ...(t.from === undefined ? {} : { from: t.from }),
  ...(t.maxFeePerGas === undefined ? {} : { maxFeePerGas: t.maxFeePerGas }),
  ...(t.maxPriorityFeePerGas === undefined ? {} : { maxPriorityFeePerGas: t.maxPriorityFeePerGas }),
  ...(t.gasLimit === undefined ? {} : { gasLimit: t.gasLimit }),
});

/** True when decoding produced a non-`unknown` (authorizable) intent. */
const authorized = (r: unknown) => (r as { kind: string }).kind !== 'unknown';

describe('decodeTx fail-closed (seeded fuzz, GP-TX-DECODE-01)', () => {
  it('positive controls: pristine fixtures all decode to an intent', () => {
    for (const n of names) expect(authorized(decodeTx(bases[n]!)), n).toBe(true);
  });

  it(`${RUNS} mutated/random calldata cases: never throws, authorized only when byte-canonical, deterministic`, () => {
    let accepted = 0;
    fc.assert(
      fc.property(mutation, (m) => {
        const { tx, data } = mutate(m);
        let r1: unknown;
        expect(() => { r1 = decodeTx(tx); }).not.toThrow();
        expect(decodeTx(tx)).toEqual(r1);
        if (authorized(r1)) {
          accepted++;
          // An accepted mutation must itself be a canonical encoding of the decoded intent: rebuilding the
          // transaction from the intent reproduces the exact bytes (so no dirty padding/trailing/truncated data).
          const rebuilt = buildTx(r1 as never, gasOf(tx));
          expect(maskSig(rebuilt.data, m.base)).toBe(maskSig(data, m.base));
          expect(rebuilt.to).toBe(tx.to);
        } else {
          expect((r1 as { reason: string }).reason).toMatch(/^[A-Z0-9_]+$/);
        }
      }),
      { seed: SEED, numRuns: RUNS },
    );
    // Negative-control sanity: the generator reaches both outcomes (valid word replacements are accepted).
    expect(accepted).toBeGreaterThan(0);
    expect(accepted).toBeLessThan(RUNS);
  });

  it('mutation negative control: dirty padding, trailing bytes, truncation and unsupported selectors never authorize', () => {
    for (const n of names) {
      const base = bases[n]!;
      const sel = base.data.slice(2, 10);
      const body = base.data.slice(10);
      // trailing bytes
      expect(decodeTx({ ...base, data: `${base.data}00` as Hex })).toEqual({ kind: 'unknown', reason: 'TRAILING_BYTES' });
      // truncation at every byte boundary
      for (let cut = 0; cut < base.data.length - 2; cut += 2) {
        expect(authorized(decodeTx({ ...base, data: base.data.slice(0, 2 + cut) })), `${n}@${cut}`).toBe(false);
      }
      // dirty high bits in every head word (addresses, uint8, bool-like words) must not authorize unless the word is uint256
      for (let i = 0; i < Math.min(8, Math.floor(body.length / 64)); i++) {
        const orig = BigInt(`0x${body.slice(i * 64, i * 64 + 64)}`);
        const dirty = orig | (1n << 255n);
        const d = `0x${sel}${body.slice(0, i * 64)}${w64(dirty)}${body.slice(i * 64 + 64)}` as Hex;
        let r: unknown;
        expect(() => { r = decodeTx({ ...base, data: d }); }).not.toThrow();
        if (authorized(r)) expect(d).toBe(buildTx(r as never, gasOf(base)).data);
      }
    }
    for (const s of ['a22cb465', '39509351', 'a457c2d7', '23b872dd', '095ea7b3'.replace('095ea7b3', 'deadbeef'), '00000000', 'ffffffff']) {
      const r = decodeTx({ ...bases.approve!, data: `0x${s}${'00'.repeat(64)}` as Hex }) as { kind: string };
      expect(r.kind).toBe('unknown');
    }
  });

  it('out-of-range uint8 v (every wide word) is NON_CANONICAL_CALLDATA, never a throw', () => {
    const base = bases.payERC20WithPermit!;
    const at = 10 + 7 * 64;
    fc.assert(
      fc.property(fc.bigInt({ min: 256n, max: (1n << 256n) - 1n }), (v) => {
        const tx = { ...base, data: `${base.data.slice(0, at)}${w64(v)}${base.data.slice(at + 64)}` as Hex };
        const r = decodeTx(tx) as { kind: string; reason: string };
        expect(r.kind).toBe('unknown');
        // viem rejects words beyond 2^53 itself (MALFORMED); smaller out-of-range words reach re-encoding (NON_CANONICAL).
        expect(['NON_CANONICAL_CALLDATA', 'MALFORMED_CALLDATA']).toContain(r.reason);
        if (v <= (1n << 53n) - 1n) expect(r.reason).toBe('NON_CANONICAL_CALLDATA');
      }),
      { seed: SEED + 1, numRuns: 2000 },
    );
  });

  it('extremely large calldata and non-hex input do not throw out of the decoder', () => {
    const base = bases.approve!;
    expect(() => decodeTx({ ...base, data: `${base.data}${'ab'.repeat(200_000)}` as Hex })).not.toThrow();
    expect(authorized(decodeTx({ ...base, data: `${base.data}${'ab'.repeat(200_000)}` as Hex }))).toBe(false);
    for (const bad of ['0x', '0xzz', '0x1', 'not-hex', '']) {
      let r: unknown;
      expect(() => { r = decodeTx({ ...base, data: bad }); }, bad).not.toThrow();
      expect(authorized(r), bad).toBe(false);
    }
  });
});

describe('decodeTx bounded stress (GP-TX-DECODE-01)', () => {
  it('15,000 repeated decodes: no exception, deterministic, bounded heap growth and time', () => {
    const inputs: TxInput[] = [];
    fc.assert(fc.property(mutation, (m) => { inputs.push(mutate(m).tx); }), { seed: SEED + 2, numRuns: 500 });
    const expected = inputs.map((t) => JSON.stringify(decodeTx(t), bigintSafe));
    globalThis.gc?.();
    const heap0 = process.memoryUsage().heapUsed;
    const t0 = Date.now();
    for (let round = 0; round < 30; round++) {
      inputs.forEach((t, i) => {
        const out = JSON.stringify(decodeTx(t), bigintSafe);
        if (out !== expected[i]) throw new Error(`nondeterministic decode at ${i} round ${round}`);
      });
    }
    globalThis.gc?.();
    expect(Date.now() - t0).toBeLessThan(45_000);
    expect(process.memoryUsage().heapUsed - heap0).toBeLessThan(150 * 1024 * 1024);
  });
});
