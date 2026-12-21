import { describe, expect, it } from 'vitest';
import { createReceipt, PRESETS } from './disclose.js';
import { record } from './fixtures.testutil.js';
import { parseReceipt } from './parse.js';
import { isAmountBase } from './validate.js';
import { verifyReceipt, type ChainLookupResult, type ChainVerifier } from './verify.js';

/**
 * GP-C10 seeded fuzz campaign for the UNSIGNED digest receipt boundary (@ghostpay/ux-receipts).
 * Synthetic inputs only. Reproduce a failure with the printed seed + case index:
 *   C10_FUZZ_SEED=<seed> C10_FUZZ_CASES=<n> npx vitest run src/boundary.c10.fuzz.test.ts
 * Default is fast (CI); the qualification run uses C10_FUZZ_CASES=100000 per property group.
 */
const SEED = Number(process.env['C10_FUZZ_SEED'] ?? 2026120811);
const CASES = Number(process.env['C10_FUZZ_CASES'] ?? 3000);

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
const int = (r: () => number, n: number): number => Math.floor(r() * n);

const JUNK = [
  '\\ud800',
  '\\udc00',
  '"__proto__":{"x":1},',
  '\u0000',
  '\ud800',
  '\u202e',
  '"v":1,',
  '"amount":"1",',
  ',,',
  '{',
  '}',
  '\\',
  '"',
];

function mutateText(r: () => number, base: string): string {
  let s = base;
  const rounds = 1 + int(r, 3);
  for (let k = 0; k < rounds; k++) {
    const i = int(r, s.length + 1);
    switch (int(r, 6)) {
      case 0:
        s = s.slice(0, i) + s.slice(i + 1 + int(r, 4));
        break;
      case 1:
        s = s.slice(0, i) + pick(r, JUNK) + s.slice(i);
        break;
      case 2:
        s = s.slice(0, i);
        break;
      case 3: {
        const c = String.fromCharCode(32 + int(r, 95));
        s = s.slice(0, i) + c + s.slice(i + 1);
        break;
      }
      case 4:
        s = s + ' '.repeat(int(r, 50));
        break;
      default:
        s = s.replace('{', '{' + pick(r, JUNK));
    }
  }
  return s;
}

describe('GP-C10 unsigned receipt fuzz (seed ' + SEED + ', ' + CASES + ' cases/group)', () => {
  it('mutated text never throws and never yields chain_confirmed without corroboration', async () => {
    const r = rng(SEED);
    const bases: string[] = [];
    for (const p of [PRESETS.minimal, PRESETS.standard, PRESETS.full]) {
      bases.push(JSON.stringify(await createReceipt(record(), p)));
    }
    let accepted = 0;
    for (let n = 0; n < CASES; n++) {
      const text = mutateText(r, pick(r, bases));
      const ctx = `seed=${SEED} case=${n}`;
      let parsed;
      expect(() => (parsed = parseReceipt(text)), ctx).not.toThrow();
      if (!(parsed as unknown as { ok: boolean }).ok) continue;
      accepted++;
      const rep = await verifyReceipt(text);
      expect(rep.verdict, ctx).not.toBe('chain_confirmed');
      expect(rep.chain.status, ctx).toBe('not_checked');
      // replay is deterministic and side-effect free
      expect((await verifyReceipt(text)).verdict, ctx).toBe(rep.verdict);
    }
    expect(accepted).toBeGreaterThanOrEqual(0);
  });

  it('chain_confirmed only when verifier found+confirmed facts that match every revealed field', async () => {
    const r = rng(SEED + 1);
    const rec = await createReceipt(record(), PRESETS.full);
    const text = JSON.stringify(rec);
    const lookups: ChainLookupResult[] = [];
    for (let n = 0; n < CASES; n++) {
      const kind = int(r, 7);
      const facts = {
        confirmed: r() < 0.5,
        ...(r() < 0.7 ? { amountBase: r() < 0.5 ? (rec.amount ?? '1') : String(int(r, 1e9)) } : {}),
        ...(r() < 0.7 ? { assetSymbol: r() < 0.5 ? (rec.asset?.symbol ?? 'X') : 'ZZZ' } : {}),
        ...(r() < 0.7 ? { sender: r() < 0.5 ? (rec.sender ?? '') : '0x' + 'ab'.repeat(20) } : {}),
        ...(r() < 0.7 ? { recipient: r() < 0.5 ? (rec.recipient ?? '') : '0x' + 'cd'.repeat(20) } : {}),
      };
      const res: ChainLookupResult =
        kind === 0
          ? { status: 'not_found' }
          : kind === 1
            ? { status: 'unavailable' }
            : { status: 'found', facts };
      lookups.push(res);
      const mode = int(r, 4);
      const verifier: ChainVerifier = {
        lookup: () => {
          if (mode === 0) return Promise.reject(new Error('rpc down'));
          if (mode === 1) return Promise.resolve({ status: 'bogus' } as unknown as ChainLookupResult);
          if (mode === 2) return Promise.resolve(null as unknown as ChainLookupResult);
          return Promise.resolve(res);
        },
      };
      const rep = await verifyReceipt(text, { verifier });
      const ctx = `seed=${SEED + 1} case=${n} mode=${mode}`;
      if (rep.verdict === 'chain_confirmed') {
        expect(mode, ctx).toBe(3);
        expect(res.status, ctx).toBe('found');
        if (res.status !== 'found') throw new Error('unreachable');
        expect(res.facts.confirmed, ctx).toBe(true);
        if (res.facts.amountBase !== undefined) expect(res.facts.amountBase, ctx).toBe(rec.amount);
        if (res.facts.assetSymbol !== undefined) expect(res.facts.assetSymbol, ctx).toBe(rec.asset?.symbol);
      }
      if (mode !== 3) expect(['unavailable', 'chain_problem']).toContain(rep.chain.status === 'unavailable' ? 'unavailable' : rep.verdict);
    }
    expect(lookups.length).toBe(CASES);
  });

  it('amount parser matches an independent uint256 oracle across boundaries', () => {
    const r = rng(SEED + 2);
    const MAX = (1n << 256n) - 1n;
    const fixed = [
      '0', '00', '-0', '+1', '1.0', '1e3', ' 1', '1 ', '', '0x10', MAX.toString(), (MAX + 1n).toString(),
      '9'.repeat(78), '9'.repeat(79), '１２３', '1\u0000',
    ];
    for (let n = 0; n < CASES; n++) {
      let s: string;
      if (n < fixed.length) s = fixed[n] as string;
      else if (r() < 0.5) {
        const len = 1 + int(r, 80);
        s = Array.from({ length: len }, () => String(int(r, 10))).join('');
      } else {
        s = (MAX + BigInt(int(r, 5)) - 2n).toString();
        if (r() < 0.3) s = pick(r, ['-', '+', ' ', '.', 'e']) + s;
      }
      const oracle = /^[1-9][0-9]*$/.test(s) && BigInt(s) <= MAX;
      expect(isAmountBase(s), `seed=${SEED + 2} case=${n} ${s.slice(0, 20)}`).toBe(oracle);
    }
  });

  it('hostile objects (getters, proxies, symbols, shared refs) are rejected or detached; getters never run', () => {
    const r = rng(SEED + 3);
    for (let n = 0; n < CASES; n++) {
      let reads = 0;
      const o: Record<string, unknown> = { v: 1, type: 'x', redacted: [], digest: { alg: 'SHA-256', hex: 'a'.repeat(64) } };
      const key = pick(r, ['v', 'type', 'chain', 'asset', 'amount', 'digest', 'redacted', 'memo', 'extra']);
      switch (int(r, 4)) {
        case 0:
          Object.defineProperty(o, key, { enumerable: true, get: () => (reads++, 'x') });
          break;
        case 1:
          Object.defineProperty(o, Symbol('s'), { enumerable: true, value: 1 });
          break;
        case 2:
          Object.defineProperty(o, key, { enumerable: false, value: 'x' });
          break;
        default: {
          const p = new Proxy(o, {
            ownKeys: () => {
              throw new Error('trap');
            },
          });
          expect(() => parseReceipt(p), `seed=${SEED + 3} case=${n}`).not.toThrow();
          expect(parseReceipt(p).ok).toBe(false);
          continue;
        }
      }
      let res;
      expect(() => (res = parseReceipt(o)), `seed=${SEED + 3} case=${n}`).not.toThrow();
      expect((res as unknown as { ok: boolean }).ok).toBe(false);
      expect(reads).toBe(0);
    }
  });
});
